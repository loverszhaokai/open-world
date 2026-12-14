import { describe, expect, it } from "vitest";
import {
  MODEL_FALLBACK_CONTEXT_KEY,
  applyRunModelFallback,
  readActiveRunModelFallback,
  readAgentModelFallbacks,
  resolveNextModelFallback,
} from "./model-fallback.js";

const primary = {
  adapterType: "claude_local",
  adapterConfig: {
    model: "claude-opus-5-5",
    cwd: "/work",
    fallbacks: [
      { adapterType: "codex_local", model: "gpt-5.6" },
      { adapterType: "claude_local", model: "claude-sonnet-5-5" },
    ],
  },
  runtimeConfig: {},
};

describe("model fallback chain", () => {
  it("keeps only well-formed entries the heartbeat can execute", () => {
    expect(readAgentModelFallbacks({
      fallbacks: [
        { adapterType: "codex_local", model: "gpt-5.6" },
        { adapterType: "codex_local" },
        { adapterType: "", model: "x" },
        { adapterType: "paperclip_runner", model: "x" },
        "claude_local",
      ],
    })).toEqual([{ adapterType: "codex_local", model: "gpt-5.6" }]);
    expect(readAgentModelFallbacks({})).toEqual([]);
    expect(readAgentModelFallbacks({ fallbacks: "codex_local" })).toEqual([]);
  });

  it("walks the chain one entry per quota failure and stops at its end", () => {
    const first = resolveNextModelFallback(primary, {});
    expect(first).toEqual({ adapterType: "codex_local", model: "gpt-5.6", index: 0 });
    const second = resolveNextModelFallback(primary, { [MODEL_FALLBACK_CONTEXT_KEY]: first });
    expect(second).toEqual({ adapterType: "claude_local", model: "claude-sonnet-5-5", index: 1 });
    expect(resolveNextModelFallback(primary, { [MODEL_FALLBACK_CONTEXT_KEY]: second })).toBeNull();
  });

  it("does nothing when no fallbacks are configured", () => {
    const agent = { ...primary, adapterConfig: { model: "claude-opus-5-5" } };
    expect(resolveNextModelFallback(agent, {})).toBeNull();
    expect(applyRunModelFallback(agent, {})).toBe(agent);
  });

  it("leaves native runner and managed AI connection agents to their own provider selection", () => {
    expect(resolveNextModelFallback({ ...primary, adapterType: "paperclip_runner" }, {})).toBeNull();
    expect(resolveNextModelFallback({ ...primary, runtimeConfig: { aiConnection: { mode: "router" } } }, {})).toBeNull();
  });

  it("executes the selected fallback with its model and the agent's other settings", () => {
    const context = { [MODEL_FALLBACK_CONTEXT_KEY]: { adapterType: "codex_local", model: "gpt-5.6", index: 0 } };
    const effective = applyRunModelFallback(primary, context);
    expect(effective.adapterType).toBe("codex_local");
    expect(effective.adapterConfig).toMatchObject({ model: "gpt-5.6", cwd: "/work" });
    expect(primary.adapterConfig.model).toBe("claude-opus-5-5");
  });

  it("drops a selection that no longer matches the agent's current chain", () => {
    const context = { [MODEL_FALLBACK_CONTEXT_KEY]: { adapterType: "codex_local", model: "gpt-5.6", index: 0 } };
    const edited = { ...primary, adapterConfig: { model: "claude-opus-5-5", fallbacks: [{ adapterType: "codex_local", model: "gpt-5.7" }] } };
    expect(readActiveRunModelFallback(edited, context)).toBeNull();
    expect(applyRunModelFallback(edited, context)).toBe(edited);
    const removed = { ...primary, adapterConfig: { model: "claude-opus-5-5" } };
    expect(applyRunModelFallback(removed, context)).toBe(removed);
  });
});
