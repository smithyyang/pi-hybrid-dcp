import { getAgentDir, estimateTokens } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import fs from "node:fs";
import path from "node:path";

const DEFAULT_CONFIG = {
  enabled: true,
  debug: false,
  auto: {
    enabled: true,
    mode: "either", // absolute | percent | either
    maxContextTokens: 150000,
    maxContextPercent: 0.85,
    cooldownMs: 15000,
    continueAfterCompact: true,
    continuePrompt: "Continue with the current task.",
    customInstructions:
      "Focus on the active task, recent decisions, unfinished work, and what remains to be done.",
    checkOnTurnStart: true,
    checkOnTurnEnd: true,
    checkOnSessionResume: true,
  },
  pruning: {
    enabled: true,
    recentUserTurnsProtect: 8,
    deduplicate: true,
    replaceLargeOutputs: true,
    largeOutputMinChars: 2000,
    purgeErrors: true,
    purgeErrorAfterUserTurns: 4,
    supersedeWrites: true,
    protectedTools: ["subagent", "task", "todo"],
    protectedFilePatterns: [],
  },
};

const ENTRY_BLOCK_TYPE = "pi-hybrid-dcp-block";
const ENTRY_PRUNE_TYPE = "pi-hybrid-dcp-prune";
const ENTRY_SETTINGS_TYPE = "pi-hybrid-dcp-settings";

function mergeDeep(base, override) {
  if (!override || typeof override !== "object") return structuredClone(base);
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [key, value] of Object.entries(override)) {
    const current = out[key];
    if (
      current &&
      value &&
      typeof current === "object" &&
      typeof value === "object" &&
      !Array.isArray(current) &&
      !Array.isArray(value)
    ) {
      out[key] = mergeDeep(current, value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

function stripJsonComments(input) {
  return input
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
}

function safeReadJson(file) {
  try {
    if (!fs.existsSync(file)) return null;
    const raw = fs.readFileSync(file, "utf8");
    return JSON.parse(stripJsonComments(raw));
  } catch {
    return null;
  }
}

function getConfigPaths(cwd) {
  return [
    path.join(getAgentDir(), "extensions", "pi-hybrid-dcp.jsonc"),
    path.join(getAgentDir(), "extensions", "pi-hybrid-dcp.json"),
    path.join(cwd, ".pi", "extensions", "pi-hybrid-dcp.jsonc"),
    path.join(cwd, ".pi", "extensions", "pi-hybrid-dcp.json"),
  ];
}

function loadConfig(cwd) {
  let config = structuredClone(DEFAULT_CONFIG);
  for (const file of getConfigPaths(cwd)) {
    const json = safeReadJson(file);
    if (json) config = mergeDeep(config, json);
  }
  return config;
}

function normalizeContentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((c) => c && c.type === "text")
    .map((c) => c.text || "")
    .join("\n");
}

function estimateMessageSize(msg) {
  try {
    return estimateTokens(msg);
  } catch {
    return Math.ceil(JSON.stringify(msg).length / 4);
  }
}

function estimateMessagesSize(messages) {
  return messages.reduce((sum, m) => sum + estimateMessageSize(m), 0);
}

function getCurrentUsage(ctx, fallbackMessages) {
  const usage = ctx.getContextUsage?.();
  if (usage && usage.tokens !== null) {
    return {
      tokens: usage.tokens,
      contextWindow: usage.contextWindow || ctx.model?.contextWindow || 0,
      percent: usage.percent,
    };
  }
  const estimated = estimateMessagesSize(fallbackMessages || []);
  const contextWindow = ctx.model?.contextWindow || 0;
  return {
    tokens: estimated,
    contextWindow,
    percent: contextWindow > 0 ? estimated / contextWindow : null,
  };
}

function matchesProtectedFile(filePath, patterns) {
  if (!filePath || !patterns?.length) return false;
  return patterns.some((p) => {
    if (p === filePath) return true;
    const normalized = p.replace(/\*\*/g, ".*").replace(/\*/g, "[^/]*").replace(/\./g, "\\.");
    try {
      return new RegExp(`^${normalized}$`).test(filePath);
    } catch {
      return false;
    }
  });
}

function getUserTurnIndexByMessageIndex(messages) {
  const turnAt = new Array(messages.length).fill(0);
  let turn = 0;
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]?.role === "user") turn += 1;
    turnAt[i] = turn;
  }
  return { turnAt, totalTurns: turn };
}

function buildToolCallMap(messages) {
  const map = new Map();
  for (const msg of messages) {
    if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue;
    for (const part of msg.content) {
      if (part?.type === "toolCall") {
        map.set(part.id, {
          toolName: part.name,
          args: part.arguments || {},
          provider: msg.provider,
          model: msg.model,
        });
      }
    }
  }
  return map;
}

function extractFilePath(toolName, args) {
  if (!args || typeof args !== "object") return null;
  if (toolName === "read" || toolName === "write" || toolName === "edit") {
    return args.path || args.file_path || null;
  }
  return args.path || args.filePath || null;
}

function makePlaceholderMessage(original, text) {
  return {
    ...original,
    content: [{ type: "text", text }],
  };
}

function cloneMessage(msg) {
  return JSON.parse(JSON.stringify(msg));
}

function shouldProtectByRecency(index, turnAt, totalTurns, protectRecentUserTurns) {
  const turn = turnAt[index] || 0;
  return turn >= Math.max(0, totalTurns - protectRecentUserTurns + 1);
}

function fingerprintTool(toolName, args) {
  const sorted = JSON.stringify(args, Object.keys(args || {}).sort());
  return `${toolName}::${sorted}`;
}

function makeCompressionSummaryMessage(block) {
  return {
    role: "user",
    content: [
      {
        type: "text",
        text: `[DCP block b${block.id}: ${block.label}]\n${block.summary}`,
      },
    ],
    timestamp: Date.now(),
  };
}

function rebuildPersistentState(ctx, runtimeState) {
  runtimeState.blocks = [];
  runtimeState.nextBlockId = 1;
  runtimeState.sweepIds = new Set();
  runtimeState.enabled = runtimeState.enabled ?? true;

  for (const entry of ctx.sessionManager.getEntries()) {
    if (entry.type !== "custom") continue;
    if (entry.customType === ENTRY_BLOCK_TYPE) {
      const data = entry.data || {};
      const existing = runtimeState.blocks.find((b) => b.id === data.id);
      if (data.action === "add" && !existing) {
        runtimeState.blocks.push({
          id: data.id,
          label: data.label,
          summary: data.summary,
          startTimestamp: data.startTimestamp,
          endTimestamp: data.endTimestamp,
          active: true,
          createdAt: data.createdAt || Date.now(),
        });
        runtimeState.nextBlockId = Math.max(runtimeState.nextBlockId, (data.id || 0) + 1);
      } else if (data.action === "decompress" && existing) {
        existing.active = false;
      } else if (data.action === "recompress" && existing) {
        existing.active = true;
      }
    }
    if (entry.customType === ENTRY_PRUNE_TYPE) {
      const data = entry.data || {};
      if (data.action === "sweep" && Array.isArray(data.toolCallIds)) {
        for (const id of data.toolCallIds) runtimeState.sweepIds.add(id);
      }
      if (data.action === "unsweep" && Array.isArray(data.toolCallIds)) {
        for (const id of data.toolCallIds) runtimeState.sweepIds.delete(id);
      }
      if (data.action === "clear-sweep") {
        runtimeState.sweepIds.clear();
      }
    }
    if (entry.customType === ENTRY_SETTINGS_TYPE) {
      const data = entry.data || {};
      if (typeof data.enabled === "boolean") {
        runtimeState.enabled = data.enabled;
      }
    }
  }
  runtimeState.blocks.sort((a, b) => a.startTimestamp - b.startTimestamp);
}

function applyCompressionBlocks(messages, blocks) {
  const active = blocks.filter((b) => b.active).sort((a, b) => a.startTimestamp - b.startTimestamp);
  if (!active.length) return messages;

  const out = [];
  for (const msg of messages) {
    const ts = typeof msg.timestamp === "number" ? msg.timestamp : 0;
    let covering = null;
    for (const block of active) {
      if (ts >= block.startTimestamp && ts <= block.endTimestamp) {
        covering = block;
        break;
      }
    }

    if (!covering) {
      out.push(msg);
      continue;
    }

    const alreadyInjected = out.some((m) => m.__dcpBlockId === covering.id);
    if (!alreadyInjected) {
      const synthetic = makeCompressionSummaryMessage(covering);
      synthetic.__dcpBlockId = covering.id;
      out.push(synthetic);
    }
  }
  return out;
}

function analyzeAndPrune(messages, ctx, config, runtimeState) {
  if (!config.enabled || !config.pruning.enabled) {
    const usage = getCurrentUsage(ctx, messages);
    runtimeState.lastStats = {
      prunedCount: 0,
      prunedTokens: 0,
      totalToolResults: messages.filter((m) => m.role === "toolResult").length,
      contextTokens: usage.tokens,
      contextPercent: usage.percent,
      contextWindow: usage.contextWindow,
      mode: config.auto.mode,
      activeBlocks: runtimeState.blocks.filter((b) => b.active).length,
    };
    return messages;
  }

  const cloned = messages.map(cloneMessage);
  const toolCallMap = buildToolCallMap(cloned);
  const { turnAt, totalTurns } = getUserTurnIndexByMessageIndex(cloned);
  const protectedTools = new Set(config.pruning.protectedTools || []);

  let prunedCount = 0;
  let prunedTokens = 0;

  const toolResultIndexes = [];
  for (let i = 0; i < cloned.length; i++) {
    if (cloned[i]?.role === "toolResult") toolResultIndexes.push(i);
  }

  const toolResults = toolResultIndexes.map((index) => {
    const msg = cloned[index];
    const call = toolCallMap.get(msg.toolCallId) || { toolName: msg.toolName, args: {} };
    const text = normalizeContentText(msg.content);
    const filePath = extractFilePath(call.toolName || msg.toolName, call.args);
    return {
      index,
      msg,
      toolName: call.toolName || msg.toolName,
      args: call.args || {},
      filePath,
      text,
      chars: text.length,
      isError: !!msg.isError,
      turn: turnAt[index] || 0,
      protectedRecent: shouldProtectByRecency(
        index,
        turnAt,
        totalTurns,
        config.pruning.recentUserTurnsProtect,
      ),
      protectedTool: protectedTools.has(call.toolName || msg.toolName),
      protectedFile: matchesProtectedFile(filePath, config.pruning.protectedFilePatterns || []),
      swept: runtimeState.sweepIds.has(msg.toolCallId),
    };
  });

  if (config.pruning.deduplicate) {
    const latestByFingerprint = new Map();
    for (const tr of toolResults) {
      const fp = fingerprintTool(tr.toolName, tr.args);
      latestByFingerprint.set(fp, tr.index);
    }
    for (const tr of toolResults) {
      const fp = fingerprintTool(tr.toolName, tr.args);
      const latestIndex = latestByFingerprint.get(fp);
      if (
        latestIndex !== tr.index &&
        !tr.protectedRecent &&
        !tr.protectedTool &&
        !tr.protectedFile
      ) {
        const saved = estimateMessageSize(tr.msg);
        cloned[tr.index] = makePlaceholderMessage(
          tr.msg,
          `[DCP: duplicate tool result pruned. Latest ${tr.toolName} result with identical arguments is kept later in context.]`,
        );
        prunedCount += 1;
        prunedTokens += Math.max(0, saved - estimateMessageSize(cloned[tr.index]));
      }
    }
  }

  if (config.pruning.purgeErrors) {
    for (const tr of toolResults) {
      const ageInUserTurns = totalTurns - tr.turn;
      if (
        tr.isError &&
        ageInUserTurns >= config.pruning.purgeErrorAfterUserTurns &&
        !tr.protectedRecent &&
        !tr.protectedTool &&
        !tr.protectedFile
      ) {
        const saved = estimateMessageSize(tr.msg);
        cloned[tr.index] = makePlaceholderMessage(
          tr.msg,
          `[DCP: stale errored tool input/output pruned after ${ageInUserTurns} user turns. Original error remains in session history.]`,
        );
        prunedCount += 1;
        prunedTokens += Math.max(0, saved - estimateMessageSize(cloned[tr.index]));
      }
    }
  }

  if (config.pruning.supersedeWrites) {
    const latestFileUse = new Map();
    for (const tr of toolResults) {
      if (!tr.filePath) continue;
      latestFileUse.set(tr.filePath, tr.index);
    }
    for (const tr of toolResults) {
      if (!["write", "edit"].includes(tr.toolName)) continue;
      if (!tr.filePath) continue;
      const latestIndex = latestFileUse.get(tr.filePath);
      if (
        latestIndex &&
        latestIndex > tr.index &&
        !tr.protectedRecent &&
        !tr.protectedTool &&
        !tr.protectedFile
      ) {
        const saved = estimateMessageSize(tr.msg);
        cloned[tr.index] = makePlaceholderMessage(
          tr.msg,
          `[DCP: ${tr.toolName} payload pruned because later file operations on ${tr.filePath} supersede the raw content.]`,
        );
        prunedCount += 1;
        prunedTokens += Math.max(0, saved - estimateMessageSize(cloned[tr.index]));
      }
    }
  }

  if (config.pruning.replaceLargeOutputs) {
    for (const tr of toolResults) {
      const current = cloned[tr.index];
      const currentText = normalizeContentText(current.content);
      const currentChars = currentText.length;
      if (
        (tr.swept || currentChars >= config.pruning.largeOutputMinChars) &&
        !tr.protectedRecent &&
        !tr.protectedTool &&
        !tr.protectedFile &&
        !currentText.startsWith("[DCP:")
      ) {
        const saved = estimateMessageSize(current);
        cloned[tr.index] = makePlaceholderMessage(
          current,
          tr.swept
            ? `[DCP: tool output swept from active context. Re-run the tool if exact raw content is needed.]`
            : `[DCP: large ${tr.toolName} output (${currentChars} chars) pruned due to age/noise. Re-run the tool if exact raw content is needed.]`,
        );
        prunedCount += 1;
        prunedTokens += Math.max(0, saved - estimateMessageSize(cloned[tr.index]));
      }
    }
  }

  const blockApplied = applyCompressionBlocks(cloned, runtimeState.blocks);
  const usage = getCurrentUsage(ctx, blockApplied);
  runtimeState.lastStats = {
    prunedCount,
    prunedTokens,
    totalToolResults: toolResults.length,
    contextTokens: usage.tokens,
    contextPercent: usage.percent,
    contextWindow: usage.contextWindow,
    mode: config.auto.mode,
    activeBlocks: runtimeState.blocks.filter((b) => b.active).length,
  };

  return blockApplied;
}

function formatPercent(ratio) {
  if (ratio == null || Number.isNaN(ratio)) return "n/a";
  return `${(ratio * 100).toFixed(1)}%`;
}

function getTriggerStatus(usage, config) {
  const absoluteExceeded =
    config.auto.maxContextTokens > 0 && usage.tokens >= config.auto.maxContextTokens;
  const percentExceeded =
    config.auto.maxContextPercent > 0 && usage.percent != null && usage.percent >= config.auto.maxContextPercent;

  switch (config.auto.mode) {
    case "absolute":
      return absoluteExceeded;
    case "percent":
      return percentExceeded;
    case "either":
    default:
      return absoluteExceeded || percentExceeded;
  }
}

function formatStatus(runtimeState, config) {
  const stats = runtimeState.lastStats;
  if (!stats) return `DCP auto:${config.auto.mode}`;
  return `DCP ${stats.prunedTokens > 0 ? `✂${Math.round(stats.prunedTokens / 1000)}k` : "0k"} blk:${stats.activeBlocks || 0} ctx:${Math.round(stats.contextTokens / 1000)}k/${stats.contextWindow ? Math.round(stats.contextWindow / 1000) : 0}k`;
}

function summarizeRangeFromBranch(branchEntries, count) {
  const messages = branchEntries
    .filter((e) => e.type === "message" && e.message)
    .map((e) => e.message);
  if (!messages.length) {
    return null;
  }

  let selected = [];
  if (count && count > 0) {
    selected = messages.slice(-count);
  } else {
    let lastUser = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === "user") {
        lastUser = i;
        break;
      }
    }
    selected = lastUser >= 0 ? messages.slice(lastUser) : messages.slice(-6);
  }

  if (!selected.length) return null;
  const startTimestamp = selected[0].timestamp;
  const endTimestamp = selected[selected.length - 1].timestamp;
  const parts = [];
  for (const msg of selected) {
    if (msg.role === "user") {
      parts.push(`[User]\n${normalizeContentText(msg.content)}`);
    } else if (msg.role === "assistant") {
      parts.push(`[Assistant]\n${normalizeContentText(msg.content)}`);
    } else if (msg.role === "toolResult") {
      parts.push(`[Tool ${msg.toolName}]\n${normalizeContentText(msg.content).slice(0, 1000)}`);
    }
  }
  const joined = parts.join("\n\n");
  const summary = `Compressed range summary:\n\n${joined.slice(0, 5000)}`;
  return {
    startTimestamp,
    endTimestamp,
    summary,
    label: count && count > 0 ? `last-${count}-messages` : "since-last-user",
  };
}

export default function hybridDcp(pi) {
  let config = structuredClone(DEFAULT_CONFIG);
  let runtimeState = {
    enabled: true,
    pendingCompactAfterTurn: false,
    pendingInstructions: undefined,
    lastAutoCompactAt: 0,
    lastStats: null,
    blocks: [],
    nextBlockId: 1,
    sweepIds: new Set(),
  };

  function debugLog(...args) {
    if (config.debug) console.log("[pi-hybrid-dcp]", ...args);
  }

  function refreshStatus(ctx) {
    ctx.ui.setStatus("pi-hybrid-dcp", formatStatus(runtimeState, config));
  }

  function reloadConfig(ctx) {
    config = loadConfig(ctx.cwd);
    debugLog("config reloaded", config);
    refreshStatus(ctx);
  }

  function canAutoCompactNow() {
    return Date.now() - runtimeState.lastAutoCompactAt >= config.auto.cooldownMs;
  }

  function triggerCompact(ctx, source, customInstructions) {
    if (!runtimeState.enabled || !config.auto.enabled) return;
    if (!canAutoCompactNow()) return;
    runtimeState.lastAutoCompactAt = Date.now();
    debugLog("trigger compact", source);
    ctx.compact({
      customInstructions: customInstructions || config.auto.customInstructions,
      onComplete: () => {
        debugLog("compact complete", source);
        if (ctx.hasUI) {
          ctx.ui.notify(`pi-hybrid-dcp: compaction completed (${source})`, "info");
        }
        if (config.auto.continueAfterCompact) {
          setImmediate(() => {
            if (ctx.isIdle()) {
              pi.sendUserMessage(config.auto.continuePrompt);
            }
          });
        }
      },
      onError: (error) => {
        debugLog("compact error", error);
        if (ctx.hasUI) {
          ctx.ui.notify(`pi-hybrid-dcp compaction failed: ${error.message}`, "error");
        }
      },
    });
  }

  pi.on("session_start", async (event, ctx) => {
    reloadConfig(ctx);
    runtimeState.pendingCompactAfterTurn = false;
    runtimeState.pendingInstructions = undefined;
    rebuildPersistentState(ctx, runtimeState);
    if (
      runtimeState.enabled &&
      config.auto.enabled &&
      config.auto.checkOnSessionResume &&
      (event.reason === "resume" || event.reason === "fork")
    ) {
      const usage = getCurrentUsage(ctx, ctx.sessionManager.getBranch().map((e) => e.message).filter(Boolean));
      if (getTriggerStatus(usage, config)) {
        triggerCompact(ctx, "session-resume");
      }
    }
    refreshStatus(ctx);
  });

  pi.on("session_shutdown", async () => {
    // no-op
  });

  pi.on("model_select", async (_event, ctx) => {
    refreshStatus(ctx);
  });

  pi.on("turn_start", async (_event, ctx) => {
    if (!runtimeState.enabled || !config.auto.enabled || !config.auto.checkOnTurnStart) return;
    const usage = getCurrentUsage(ctx, []);
    if (getTriggerStatus(usage, config)) {
      triggerCompact(ctx, "turn-start");
    }
  });

  pi.on("context", async (event, ctx) => {
    const transformed = analyzeAndPrune(event.messages, ctx, config, runtimeState);
    refreshStatus(ctx);
    return { messages: transformed };
  });

  pi.on("turn_end", async (_event, ctx) => {
    if (!runtimeState.enabled || !config.auto.enabled || !config.auto.checkOnTurnEnd) return;
    const usage = getCurrentUsage(ctx, []);
    if (getTriggerStatus(usage, config)) {
      triggerCompact(ctx, "turn-end");
    }
    refreshStatus(ctx);
  });

  pi.on("agent_end", async (_event, ctx) => {
    if (runtimeState.pendingCompactAfterTurn) {
      const instructions = runtimeState.pendingInstructions;
      runtimeState.pendingCompactAfterTurn = false;
      runtimeState.pendingInstructions = undefined;
      setTimeout(() => triggerCompact(ctx, "manual-tool", instructions), 0);
    }
    refreshStatus(ctx);
  });

  pi.registerTool({
    name: "context_info",
    label: "Context Info",
    description:
      "Inspect current context usage, active compaction thresholds, and recent DCP pruning stats.",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      const usage = getCurrentUsage(ctx, []);
      const text = [
        `Current context: ${usage.tokens} tokens`,
        usage.percent == null ? null : `Context fullness: ${formatPercent(usage.percent)}`,
        usage.contextWindow ? `Context window: ${usage.contextWindow}` : null,
        `Trigger mode: ${config.auto.mode}`,
        config.auto.maxContextTokens ? `Absolute threshold: ${config.auto.maxContextTokens}` : null,
        config.auto.maxContextPercent ? `Percent threshold: ${formatPercent(config.auto.maxContextPercent)}` : null,
        runtimeState.lastStats
          ? `Last prune: ${runtimeState.lastStats.prunedCount} messages, ~${runtimeState.lastStats.prunedTokens} tokens saved`
          : null,
        `Active compression blocks: ${runtimeState.blocks.filter((b) => b.active).length}`,
      ]
        .filter(Boolean)
        .join("\n");
      return {
        content: [{ type: "text", text }],
        details: {
          usage,
          auto: config.auto,
          pruning: config.pruning,
          stats: runtimeState.lastStats,
          blocks: runtimeState.blocks,
        },
      };
    },
  });

  pi.registerTool({
    name: "compact_context",
    label: "Compact Context",
    description:
      "Request Pi built-in compaction after this turn. Optional focus instructions can bias the summary.",
    parameters: Type.Object({
      focus: Type.Optional(Type.String({ description: "Optional focus instructions for the compaction summary" })),
    }),
    async execute(_toolCallId, params) {
      runtimeState.pendingCompactAfterTurn = true;
      runtimeState.pendingInstructions = params.focus || undefined;
      return {
        content: [
          { type: "text", text: "Compaction has been scheduled for after the current turn finishes." },
        ],
        details: { scheduled: true, focus: params.focus || null },
        terminate: true,
      };
    },
  });

  pi.registerCommand("dcp", {
    description: "Hybrid DCP controls: status, context, compact, sweep, decompress, recompress, reload, enable, disable",
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const cmd = parts[0] || "help";

      if (cmd === "help") {
        ctx.ui.notify(
          [
            "/dcp status             Show effective status",
            "/dcp context            Show context + pruning info",
            "/dcp compact [focus]    Trigger compaction now",
            "/dcp sweep [N]          Sweep last N tool outputs, or since last user",
            "/dcp decompress [id]    List or disable compression blocks",
            "/dcp recompress <id>    Re-enable a decompressed block",
            "/dcp reload             Reload config from disk",
            "/dcp enable             Enable for this session",
            "/dcp disable            Disable for this session",
          ].join("\n"),
          "info",
        );
        return;
      }

      if (cmd === "status") {
        const usage = getCurrentUsage(ctx, []);
        ctx.ui.notify(
          [
            `enabled: ${runtimeState.enabled}`,
            `tokens: ${usage.tokens}`,
            `percent: ${formatPercent(usage.percent)}`,
            `window: ${usage.contextWindow || "n/a"}`,
            `mode: ${config.auto.mode}`,
            `maxContextTokens: ${config.auto.maxContextTokens}`,
            `maxContextPercent: ${formatPercent(config.auto.maxContextPercent)}`,
            runtimeState.lastStats
              ? `last prune: ${runtimeState.lastStats.prunedCount} msgs / ~${runtimeState.lastStats.prunedTokens} tokens`
              : "last prune: none",
            `active blocks: ${runtimeState.blocks.filter((b) => b.active).length}`,
            `swept tool ids: ${runtimeState.sweepIds.size}`,
          ].join("\n"),
          "info",
        );
        return;
      }

      if (cmd === "context") {
        const usage = getCurrentUsage(ctx, []);
        const blockLines = runtimeState.blocks.length
          ? runtimeState.blocks
              .map((b) => `b${b.id} [${b.active ? "active" : "off"}] ${b.label}`)
              .join("\n")
          : "none";
        ctx.ui.notify(
          [
            `Context: ${usage.tokens} tokens (${formatPercent(usage.percent)})`,
            `Window: ${usage.contextWindow || "n/a"}`,
            `Pruned count: ${runtimeState.lastStats?.prunedCount || 0}`,
            `Pruned tokens: ${runtimeState.lastStats?.prunedTokens || 0}`,
            `Compression blocks:\n${blockLines}`,
          ].join("\n"),
          "info",
        );
        return;
      }

      if (cmd === "reload") {
        reloadConfig(ctx);
        rebuildPersistentState(ctx, runtimeState);
        ctx.ui.notify("pi-hybrid-dcp config reloaded", "success");
        return;
      }

      if (cmd === "enable") {
        runtimeState.enabled = true;
        pi.appendEntry(ENTRY_SETTINGS_TYPE, { enabled: true });
        refreshStatus(ctx);
        ctx.ui.notify("pi-hybrid-dcp enabled for this session", "success");
        return;
      }

      if (cmd === "disable") {
        runtimeState.enabled = false;
        pi.appendEntry(ENTRY_SETTINGS_TYPE, { enabled: false });
        refreshStatus(ctx);
        ctx.ui.notify("pi-hybrid-dcp disabled for this session", "warning");
        return;
      }

      if (cmd === "compact") {
        const focus = parts.slice(1).join(" ") || undefined;
        triggerCompact(ctx, "manual-command", focus);
        return;
      }

      if (cmd === "sweep") {
        const n = parts[1] ? parseInt(parts[1], 10) : 0;
        const branchEntries = ctx.sessionManager.getBranch();
        const branchMessages = branchEntries
          .filter((e) => e.type === "message" && e.message)
          .map((e) => e.message);
        const toolCallMap = buildToolCallMap(branchMessages);
        const toolResults = branchMessages.filter((m) => m.role === "toolResult");

        let candidates = [];
        if (n > 0) {
          candidates = toolResults.slice(-n);
        } else {
          let lastUserIdx = -1;
          for (let i = branchMessages.length - 1; i >= 0; i--) {
            if (branchMessages[i].role === "user") {
              lastUserIdx = i;
              break;
            }
          }
          candidates = lastUserIdx >= 0 ? branchMessages.slice(lastUserIdx).filter((m) => m.role === "toolResult") : toolResults;
        }

        const protectedTools = new Set(config.pruning.protectedTools || []);
        const toSweep = [];
        for (const msg of candidates) {
          const call = toolCallMap.get(msg.toolCallId) || { toolName: msg.toolName };
          if (protectedTools.has(call.toolName || msg.toolName)) continue;
          toSweep.push(msg.toolCallId);
          runtimeState.sweepIds.add(msg.toolCallId);
        }
        pi.appendEntry(ENTRY_PRUNE_TYPE, { action: "sweep", toolCallIds: toSweep });
        ctx.ui.notify(`Swept ${toSweep.length} tool output(s) from active context`, "info");
        return;
      }

      if (cmd === "decompress") {
        const id = parts[1] ? parseInt(parts[1], 10) : null;
        if (!id) {
          const active = runtimeState.blocks.filter((b) => b.active);
          if (!active.length) {
            ctx.ui.notify("No active compression blocks.", "info");
            return;
          }
          ctx.ui.notify(active.map((b) => `b${b.id} ${b.label}`).join("\n"), "info");
          return;
        }
        const block = runtimeState.blocks.find((b) => b.id === id);
        if (!block) {
          ctx.ui.notify(`No block b${id}`, "warning");
          return;
        }
        block.active = false;
        pi.appendEntry(ENTRY_BLOCK_TYPE, { action: "decompress", id });
        ctx.ui.notify(`Decompressed block b${id}`, "success");
        return;
      }

      if (cmd === "recompress") {
        const id = parts[1] ? parseInt(parts[1], 10) : null;
        if (!id) {
          ctx.ui.notify("Usage: /dcp recompress <id>", "warning");
          return;
        }
        const block = runtimeState.blocks.find((b) => b.id === id);
        if (!block) {
          ctx.ui.notify(`No block b${id}`, "warning");
          return;
        }
        block.active = true;
        pi.appendEntry(ENTRY_BLOCK_TYPE, { action: "recompress", id });
        ctx.ui.notify(`Recompressed block b${id}`, "success");
        return;
      }

      if (cmd === "compress") {
        const count = parts[1] ? parseInt(parts[1], 10) : 0;
        const branch = ctx.sessionManager.getBranch();
        const summary = summarizeRangeFromBranch(branch, count);
        if (!summary) {
          ctx.ui.notify("Nothing suitable to compress yet.", "warning");
          return;
        }
        const id = runtimeState.nextBlockId++;
        const block = {
          id,
          label: summary.label,
          summary: summary.summary,
          startTimestamp: summary.startTimestamp,
          endTimestamp: summary.endTimestamp,
          active: true,
          createdAt: Date.now(),
        };
        runtimeState.blocks.push(block);
        runtimeState.blocks.sort((a, b) => a.startTimestamp - b.startTimestamp);
        pi.appendEntry(ENTRY_BLOCK_TYPE, { action: "add", ...block });
        ctx.ui.notify(`Created compression block b${id} (${block.label})`, "success");
        return;
      }

      ctx.ui.notify(`Unknown /dcp subcommand: ${cmd}`, "warning");
    },
  });
}
