window.__ModuleLoader__.load({
	id: "dsh-szg-model-chain",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name2 in all)
    __defProp(target, name2, { get: all[name2], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/client/index.ts
var index_exports = {};
__export(index_exports, {
  apply: () => apply,
  inject: () => inject,
  name: () => name
});
module.exports = __toCommonJS(index_exports);

// src/protocol.ts
var ROUTE_PREFIX = "/szg-model-chain";
var STATE_PATH = "/szg-model-chain/state";
var EVENTS_PATH = "/szg-model-chain/events";
function asRecord(value) {
  return typeof value === "object" && value !== null ? value : {};
}
function stringOf(value) {
  return typeof value === "string" ? value : "";
}
function errorText(error) {
  if (error instanceof Error) return error.message.length > 0 ? error.message : error.name;
  return String(error);
}

// src/client/link.ts
var POLL_MS = 1e4;
var REQUEST_TIMEOUT_MS = 15e3;
function withTimeout(external) {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  if (external === void 0) return timeout;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([external, timeout]);
  return external;
}
function asRows(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const row of value) {
    const record = asRecord(row);
    const id = stringOf(record["id"]);
    if (id.length === 0) continue;
    out.push({ id, name: stringOf(record["name"]) || id });
  }
  return out;
}
function createChainLink() {
  const hasWindow = typeof window !== "undefined" && typeof document !== "undefined";
  const listeners = /* @__PURE__ */ new Set();
  let state = {
    status: "idle",
    data: null,
    error: null,
    saving: false,
    notice: null,
    streaming: false,
    models: {},
    modelsLoading: {},
    modelsErrors: {},
    capabilities: {}
  };
  let disposed = false;
  let source = null;
  let pollTimer = null;
  let inflight = null;
  let reconnectTimer = null;
  let stateRevision = 0;
  const publish = (patch) => {
    if (disposed) return;
    state = { ...state, ...patch };
    for (const listener of [...listeners]) listener();
  };
  const load = async () => {
    if (disposed) return;
    inflight?.abort();
    const controller = new AbortController();
    inflight = controller;
    const revision = stateRevision;
    publish({ status: state.data === null ? "loading" : state.status, error: null });
    try {
      const response = await fetch(STATE_PATH, {
        headers: { accept: "application/json" },
        cache: "no-store",
        signal: withTimeout(controller.signal)
      });
      const body = await response.json();
      const record = asRecord(body);
      if (record["ok"] !== true) throw new Error(stringOf(record["error"]) || `HTTP ${response.status}`);
      if (disposed || controller.signal.aborted || revision !== stateRevision) return;
      const { ok: _ok, ...snapshot } = record;
      stateRevision += 1;
      publish({ status: "ready", data: snapshot, error: null });
    } catch (error) {
      if (disposed || controller.signal.aborted || revision !== stateRevision) return;
      publish({ status: state.data === null ? "error" : "ready", error: errorText(error) });
    } finally {
      if (inflight === controller) inflight = null;
    }
  };
  const applyFrame = (payload) => {
    const record = asRecord(payload);
    if (record["ok"] !== true) return;
    const { ok: _ok, ...snapshot } = record;
    stateRevision += 1;
    publish({ status: "ready", data: snapshot, error: null });
  };
  const stopPolling = () => {
    if (pollTimer !== null) window.clearInterval(pollTimer);
    pollTimer = null;
  };
  const startPolling = () => {
    if (!hasWindow || pollTimer !== null) return;
    pollTimer = window.setInterval(() => {
      if (!disposed && !document.hidden) void load();
    }, POLL_MS);
  };
  const connect = () => {
    if (!hasWindow || disposed || typeof EventSource === "undefined") {
      startPolling();
      return;
    }
    try {
      source = new EventSource(EVENTS_PATH);
    } catch (error) {
      publish({ streaming: false, error: errorText(error) });
      startPolling();
      return;
    }
    source.addEventListener("open", () => {
      publish({ streaming: true });
      stopPolling();
      void load();
    });
    source.addEventListener("state", (event) => {
      try {
        applyFrame(JSON.parse(event.data));
      } catch {
      }
    });
    source.addEventListener("chain", (event) => {
      try {
        const frame = JSON.parse(event.data);
        if (frame !== null && typeof frame === "object" && typeof frame.text === "string") {
          publish({ notice: frame.text });
        }
      } catch {
      }
    });
    source.addEventListener("error", () => {
      publish({ streaming: false });
      startPolling();
    });
  };
  const visibility = () => {
    if (!hasWindow || disposed) return;
    if (!document.hidden) void load();
  };
  if (hasWindow) document.addEventListener("visibilitychange", visibility);
  const write = async (body, pendingNotice) => {
    if (disposed || state.saving) return false;
    const revision = stateRevision;
    publish({ saving: true, notice: null });
    try {
      const response = await fetch(ROUTE_PREFIX, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: withTimeout(void 0)
      });
      const payload = await response.json();
      const record = asRecord(payload);
      if (record["ok"] !== true) throw new Error(stringOf(record["error"]) || `HTTP ${response.status}`);
      const { ok: _ok, ...snapshot } = record;
      if (revision === stateRevision) {
        stateRevision += 1;
        publish({ status: "ready", data: snapshot, saving: false, notice: pendingNotice });
      } else {
        publish({ saving: false, notice: pendingNotice });
        void load();
      }
      return !disposed;
    } catch (error) {
      publish({ saving: false, notice: `\u64CD\u4F5C\u5931\u8D25\uFF1A${errorText(error)}` });
      return false;
    }
  };
  connect();
  scheduleInitial();
  function scheduleInitial() {
    if (!hasWindow) return;
    void load();
  }
  return {
    state: {
      getSnapshot: () => state,
      subscribe: (listener) => {
        listeners.add(listener);
        if (state.status === "idle") void load();
        return () => {
          listeners.delete(listener);
        };
      }
    },
    loadCapabilities: async (provider, model, force = false) => {
      const key = JSON.stringify([provider, model]);
      if (disposed || !provider || !model || state.capabilities[key]?.loading || !force && state.capabilities[key]) return;
      const update = (value) => publish({ capabilities: { ...state.capabilities, [key]: value } });
      update({ loading: true, efforts: [] });
      try {
        const response = await fetch(`${ROUTE_PREFIX}/capabilities?provider=${encodeURIComponent(provider)}&model=${encodeURIComponent(model)}`, { cache: "no-store", signal: withTimeout(void 0) });
        const body = asRecord(await response.json());
        if (body.ok !== true) throw new Error(stringOf(body.error) || `HTTP ${response.status}`);
        update({ loading: false, efforts: asRows(body.efforts), ...typeof body.defaultEffort === "string" ? { defaultEffort: body.defaultEffort } : {} });
      } catch (error) {
        update({ loading: false, efforts: [], error: errorText(error) });
      }
    },
    save: (enabled, entries) => {
      return write(
        { action: "save", chainEnabled: enabled, entries },
        enabled ? `\u5DF2\u4FDD\u5B58\uFF1A\u529F\u80FD\u5F00\u542F\uFF0C\u5907\u7528\u94FE ${String(entries.length)} \u6761` : "\u5DF2\u4FDD\u5B58\uFF1A\u529F\u80FD\u5173\u95ED"
      );
    },
    reset: (sessionId) => {
      void write(
        sessionId === void 0 ? { action: "reset" } : { action: "reset", sessionId },
        sessionId === void 0 ? "\u5DF2\u5F52\u4F4D\u5168\u90E8\u4F1A\u8BDD" : `\u5DF2\u5F52\u4F4D\u4F1A\u8BDD ${sessionId}`
      );
    },
    loadModels: (provider, force = false) => {
      if (disposed || provider.length === 0 || state.modelsLoading[provider]) return;
      if (!force && (state.models[provider] !== void 0 || state.modelsErrors[provider])) return;
      publish({ modelsLoading: { ...state.modelsLoading, [provider]: true }, modelsErrors: { ...state.modelsErrors, [provider]: void 0 } });
      void (async () => {
        try {
          const response = await fetch(`${ROUTE_PREFIX}/models?provider=${encodeURIComponent(provider)}`, {
            headers: { accept: "application/json" },
            cache: "no-store",
            signal: withTimeout(void 0)
          });
          const payload = await response.json();
          const record = asRecord(payload);
          if (record["ok"] !== true) throw new Error(stringOf(record["error"]) || `HTTP ${response.status}`);
          publish({
            models: { ...state.models, [provider]: asRows(record["models"]) },
            modelsLoading: { ...state.modelsLoading, [provider]: false }
          });
        } catch (error) {
          publish({
            modelsErrors: { ...state.modelsErrors, [provider]: errorText(error) },
            modelsLoading: { ...state.modelsLoading, [provider]: false },
            notice: `\u62C9\u53D6 ${provider} \u6A21\u578B\u6E05\u5355\u5931\u8D25\uFF1A${errorText(error)}`
          });
        }
      })();
    },
    dispose: () => {
      disposed = true;
      inflight?.abort();
      if (source !== null) {
        try {
          source.close();
        } catch {
        }
        source = null;
      }
      stopPolling();
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
      if (hasWindow) document.removeEventListener("visibilitychange", visibility);
      listeners.clear();
    }
  };
}

// dsh-css:./badge.css
var css = "/* Additive dock contribution: keep the owner's context meter before the badge. */\n.szgmc-status-badge {\n  order: 2;\n  min-width: 0;\n  max-width: 100%;\n  font-size: inherit;\n  color: var(--dsw-alias-label-secondary);\n  overflow: hidden;\n  text-overflow: ellipsis;\n  white-space: nowrap;\n  cursor: help;\n}\n/* Narrow docks wrap rather than squeezing the shipped statistics or overflowing. */\n:has(> .szgmc-status-badge) {\n  flex-wrap: wrap;\n  row-gap: 4px;\n}\n/* Scope ordering strictly to a dock that contains this plugin's contribution. */\n:has(> .szgmc-status-badge) > :last-child:not(.szgmc-status-badge) {\n  order: 1;\n}\n";
var tagId = "dsh-szg-model-chain/badge.css";
if (typeof document !== "undefined" && document.querySelector("style[data-plugin-css=" + JSON.stringify(tagId) + "]") === null) {
  const tag = document.createElement("style");
  tag.dataset.plugin = "dsh-szg-model-chain";
  tag.dataset.pluginCss = tagId;
  tag.textContent = css;
  document.head.appendChild(tag);
}

// src/client/ChainBadge.tsx
var import_jsx_runtime = require("react/jsx-runtime");
function ChainBadge({ sessionId, useChainState }) {
  const state = useChainState((value) => value);
  if (state.status !== "ready" || state.data?.enabled !== true) return null;
  const current = state.data.sessions.find((row) => row.sessionId === sessionId);
  if (!current || current.activeIdx < 1 || !current.activeEntry) return null;
  const route = `${current.activeEntry.provider} \xB7 ${current.activeEntry.model}`;
  const text = `\u591A\u6A21\u578B\u4F7F\u7528\u987A\u5E8F\u529F\u80FD\u5DF2\u5F00\u542F \xB7 \u5F53\u524D\u4F7F\u7528\u6A21\u578B\u4E3A\u987A\u4F4D ${current.activeIdx} \xB7 ${route}`;
  return /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
    "span",
    {
      className: "szgmc-status-badge",
      role: "status",
      "aria-live": "polite",
      title: current.reasoningNote ? `${text}
${current.reasoningNote}` : text,
      "data-chain-fired": "1",
      "data-chain-ordinal": current.activeIdx,
      "data-chain-session": sessionId,
      children: text
    }
  );
}

// src/client/ModelChain.tsx
var import_react = require("react");

// dsh-css:./chain.css
var css2 = "/*\n * \u591A\u6A21\u578B\u4F7F\u7528\u987A\u5E8F \xB7 \u6837\u5F0F\uFF08\u6D4F\u89C8\u5668\u534A\u8FB9\uFF09\u3002\n *\n * \u914D\u8272\u8D70 dsh \u4E3B\u9898 token\uFF08--dsw-*\uFF0C\u5E26 fallback\uFF09\uFF0C\u660E\u6697\u4E3B\u9898\u90FD\u8DDF\u968F\uFF1B\n * \u53EA\u6709\u300C\u5B9E\u65F6/\u79BB\u7EBF\u300D\u8FD9\u7C7B\u72B6\u6001\u8BED\u4E49\u8272\u4FDD\u7559\u5B57\u9762\u503C\uFF08\u5B83\u4EEC\u662F\u72B6\u6001\u8BED\u4E49\uFF0C\u4E0D\u662F\u4E3B\u9898\u9762\uFF09\u3002\n *\n * \u5E03\u5C40\u7EA6\u675F\uFF1A\u8BBE\u7F6E\u9875\u5185\u5BB9\u533A\u5BBD\u5EA6\u7531 shell \u51B3\u5B9A\uFF0C\u8FD9\u91CC\u53EA\u505A\u300C\u5361\u7247 + \u81EA\u9002\u5E94\u884C\u300D\uFF0C\n * \u6BCF\u884C\u7528 grid \u8BA9\u4F9B\u5E94\u5546/\u6A21\u578B\u4E24\u4E2A\u4E0B\u62C9\u5403\u6389\u5269\u4F59\u5BBD\u5EA6\uFF0C\u7A84\u5C4F\u4E5F\u80FD\u7528\u3002\n */\n\n.szgmc-root {\n  container-type: inline-size;\n  min-width: 0;\n  display: flex;\n  flex-direction: column;\n  gap: 12px;\n  padding: 4px 2px 24px;\n  color: var(--dsw-alias-label-primary, inherit);\n  font-size: 12.5px;\n}\n\n/* \u2500\u2500 \u5934\u90E8 \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500 */\n.szgmc-head {\n  display: flex;\n  flex-wrap: wrap;\n  align-items: flex-start;\n  gap: 10px;\n}\n\n.szgmc-head-title {\n  display: flex;\n  flex-direction: column;\n  gap: 4px;\n  margin-right: auto;\n  max-width: 720px;\n}\n\n.szgmc-head-title h2 {\n  margin: 0;\n  font-size: 15px;\n  font-weight: 600;\n}\n\n.szgmc-head-title p {\n  margin: 0;\n  line-height: 1.6;\n  color: var(--dsw-alias-label-secondary, #6b7280);\n}\n\n.szgmc-badge {\n  padding: 2px 8px;\n  border-radius: 999px;\n  border: 1px solid var(--dsw-alias-border-secondary, #d8dae0);\n  color: var(--dsw-alias-label-secondary, #6b7280);\n  white-space: nowrap;\n}\n\n.szgmc-badge-live {\n  color: #16a34a;\n  border-color: #16a34a55;\n}\n\n/* \u2500\u2500 \u63D0\u793A\u6761 \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500 */\n.szgmc-notice,\n.szgmc-error {\n  padding: 8px 10px;\n  border-radius: 6px;\n  line-height: 1.5;\n}\n\n.szgmc-notice {\n  background: var(--dsw-alias-bg-fill-subtle, #f6f7f9);\n  border: 1px solid var(--dsw-alias-border-secondary, #d8dae0);\n}\n\n.szgmc-error {\n  color: #b91c1c;\n  border: 1px solid #b91c1c55;\n  background: #b91c1c0d;\n}\n\n/* \u2500\u2500 \u5361\u7247 \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500 */\n.szgmc-card {\n  display: flex;\n  flex-direction: column;\n  gap: 10px;\n  padding: 12px;\n  border-radius: 8px;\n  border: 1px solid var(--dsw-alias-border-secondary, #d8dae0);\n  background: var(--dsw-alias-bg-fill, transparent);\n}\n\n.szgmc-card-head {\n  display: flex;\n  flex-wrap: wrap;\n  align-items: center;\n  gap: 8px;\n}\n\n.szgmc-card-title {\n  font-weight: 600;\n  margin-right: auto;\n}\n\n.szgmc-card-actions {\n  display: flex;\n  gap: 6px;\n}\n\n.szgmc-switch {\n  display: flex;\n  align-items: center;\n  gap: 8px;\n  cursor: pointer;\n  font-weight: 600;\n}\n\n.szgmc-hint {\n  line-height: 1.6;\n  color: var(--dsw-alias-label-secondary, #6b7280);\n}\n\n.szgmc-empty {\n  padding: 12px;\n  border-radius: 6px;\n  text-align: center;\n  color: var(--dsw-alias-label-secondary, #6b7280);\n  background: var(--dsw-alias-bg-fill-subtle, #f6f7f9);\n}\n\n/* \u2500\u2500 \u94FE\u7F16\u8F91\u5668 \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500 */\n.szgmc-rows {\n  display: flex;\n  flex-direction: column;\n  gap: 6px;\n}\n\n.szgmc-row {\n  display: grid;\n  grid-template-columns: 28px minmax(0, 1fr) minmax(0, 1.4fr) minmax(0, 1fr) auto repeat(3, 28px);\n  align-items: center;\n  gap: 6px;\n}\n\n.szgmc-ordinal {\n  text-align: center;\n  font-weight: 600;\n  color: var(--dsw-alias-label-secondary, #6b7280);\n}\n\n.szgmc-select {\n  width: 100%;\n  min-width: 0;\n  padding: 5px 6px;\n  border-radius: 6px;\n  border: 1px solid var(--dsw-alias-border-secondary, #d8dae0);\n  background: var(--dsw-alias-bg-fill, transparent);\n  color: inherit;\n  font-size: 12.5px;\n}\n\n.szgmc-select:disabled {\n  opacity: 0.6;\n}\n\n/* \u2500\u2500 \u6309\u94AE \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500 */\n.szgmc-btn {\n  padding: 5px 10px;\n  border-radius: 6px;\n  cursor: pointer;\n  border: 1px solid var(--dsw-alias-border-secondary, #d8dae0);\n  background: var(--dsw-alias-bg-fill, transparent);\n  color: inherit;\n  font-size: 12.5px;\n}\n\n.szgmc-btn:hover:not(:disabled) {\n  border-color: var(--dsw-alias-brand-primary, #2563eb);\n}\n\n.szgmc-btn:disabled {\n  opacity: 0.5;\n  cursor: not-allowed;\n}\n\n.szgmc-btn-primary {\n  color: #fff;\n  border-color: var(--dsw-alias-brand-primary, #2563eb);\n  background: var(--dsw-alias-brand-primary, #2563eb);\n}\n\n.szgmc-icon-btn {\n  width: 28px;\n  height: 26px;\n  padding: 0;\n  border-radius: 6px;\n  cursor: pointer;\n  border: 1px solid var(--dsw-alias-border-secondary, #d8dae0);\n  background: var(--dsw-alias-bg-fill, transparent);\n  color: inherit;\n}\n\n.szgmc-icon-btn:disabled {\n  opacity: 0.4;\n  cursor: not-allowed;\n}\n\n.szgmc-icon-danger:hover:not(:disabled) {\n  color: #b91c1c;\n  border-color: #b91c1c;\n}\n\n/* \u2500\u2500 \u8868\u683C \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500 */\n.szgmc-table {\n  width: 100%;\n  border-collapse: collapse;\n}\n\n.szgmc-table th,\n.szgmc-table td {\n  padding: 5px 8px;\n  text-align: left;\n  border-bottom: 1px solid var(--dsw-alias-border-secondary, #d8dae0);\n  vertical-align: middle;\n}\n\n.szgmc-table th {\n  font-weight: 600;\n  color: var(--dsw-alias-label-secondary, #6b7280);\n}\n\n.szgmc-mono {\n  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;\n  word-break: break-all;\n}\n\n.szgmc-effort { min-width: 0; display: grid; gap: 4px; overflow-wrap: anywhere; }\n.szgmc-card-actions { flex-wrap: wrap; }\n@container (max-width: 760px) {\n  .szgmc-row { grid-template-columns: 28px minmax(0, 1fr) repeat(3, 28px); }\n  .szgmc-row > select { grid-column: 2 / -1; }\n  .szgmc-effort { grid-column: 2 / -1; }\n  .szgmc-row > .szgmc-btn { grid-column: 2; }\n}\n\n.szgmc-details summary {\n  cursor: pointer;\n  color: var(--dsw-alias-label-secondary, #6b7280);\n}\n";
var tagId2 = "dsh-szg-model-chain/chain.css";
if (typeof document !== "undefined" && document.querySelector("style[data-plugin-css=" + JSON.stringify(tagId2) + "]") === null) {
  const tag = document.createElement("style");
  tag.dataset.plugin = "dsh-szg-model-chain";
  tag.dataset.pluginCss = tagId2;
  tag.textContent = css2;
  document.head.appendChild(tag);
}

// src/client/ModelChain.tsx
var import_jsx_runtime2 = require("react/jsx-runtime");
var uidSeq = 0;
function makeRow(provider = "", model = "") {
  uidSeq += 1;
  return { uid: `r${String(uidSeq)}`, provider, model };
}
function rowsOf(entries) {
  return entries.map((entry) => ({ ...makeRow(entry.provider, entry.model), reasoningEffort: entry.reasoningEffort }));
}
function entriesOf(rows) {
  return rows.map((row) => ({ provider: row.provider.trim(), model: row.model.trim(), ...row.reasoningEffort !== void 0 ? { reasoningEffort: row.reasoningEffort } : {} })).filter((entry) => entry.provider.length > 0 && entry.model.length > 0);
}
function formatTime(iso) {
  if (iso.length === 0) return "\u2014";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const now = /* @__PURE__ */ new Date();
  const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  return sameDay ? `\u4ECA\u5929 ${time}` : `${String(date.getMonth() + 1)}-${String(date.getDate())} ${time}`;
}
function ChainRow({
  row,
  index,
  total,
  providers,
  models,
  loading,
  capability,
  onRetryCapability,
  onChange,
  onRemove,
  onMove,
  onLoad
}) {
  return /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "szgmc-row", children: [
    /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("span", { className: "szgmc-ordinal", children: index + 1 }),
    /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)(
      "select",
      {
        className: "szgmc-select",
        "aria-label": `\u7B2C ${index + 1} \u6761\u4F9B\u5E94\u5546`,
        value: row.provider,
        onChange: (event) => {
          onChange({ provider: event.target.value, model: "", reasoningEffort: void 0 });
        },
        children: [
          /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("option", { value: "", children: "\u9009\u62E9\u4F9B\u5E94\u5546\u2026" }),
          providers.map((provider) => /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("option", { value: provider, children: provider }, provider))
        ]
      }
    ),
    /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)(
      "select",
      {
        className: "szgmc-select szgmc-select-model",
        "aria-label": `\u7B2C ${index + 1} \u6761\u6A21\u578B`,
        value: row.model,
        disabled: row.provider.length === 0,
        onChange: (event) => {
          onChange({ model: event.target.value, reasoningEffort: void 0 });
        },
        children: [
          /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("option", { value: "", children: row.provider.length === 0 ? "\u8BF7\u5148\u9009\u4F9B\u5E94\u5546" : loading ? "\u6B63\u5728\u62C9\u53D6\u2026" : "\u9009\u62E9\u6A21\u578B\u2026" }),
          models.map((model) => /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("option", { value: model.id, children: model.name === model.id ? model.id : `${model.name}\uFF08${model.id}\uFF09` }, model.id))
        ]
      }
    ),
    /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "szgmc-effort", children: [
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("label", { htmlFor: `szgmc-effort-${row.uid}`, children: "\u601D\u8003\u5F3A\u5EA6" }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)(
        "select",
        {
          id: `szgmc-effort-${row.uid}`,
          className: "szgmc-select",
          "aria-label": `\u7B2C ${index + 1} \u6761\u601D\u8003\u5F3A\u5EA6`,
          disabled: !row.model,
          value: row.reasoningEffort === void 0 ? "inherit" : row.reasoningEffort === null ? "default" : `effort:${row.reasoningEffort}`,
          onChange: (event) => onChange({ reasoningEffort: event.target.value === "inherit" ? void 0 : event.target.value === "default" ? null : event.target.value.slice(7) }),
          children: [
            /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("option", { value: "inherit", children: "\u7EE7\u627F\u4E3B\u6A21\u578B\uFF08\u517C\u5BB9\u6620\u5C04\uFF09" }),
            /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("option", { value: "default", children: [
              "\u76EE\u6807\u6A21\u578B\u9ED8\u8BA4",
              capability?.defaultEffort ? `\uFF08${capability.defaultEffort}\uFF09` : ""
            ] }),
            typeof row.reasoningEffort === "string" && !capability?.efforts.some((e) => e.id === row.reasoningEffort) ? /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("option", { value: `effort:${row.reasoningEffort}`, children: [
              row.reasoningEffort,
              "\uFF08\u672A\u9A8C\u8BC1/\u4E0D\u652F\u6301\uFF09"
            ] }) : null,
            capability?.efforts.map((e) => /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("option", { value: `effort:${e.id}`, children: e.name || e.id }, e.id))
          ]
        }
      ),
      capability?.loading ? /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("span", { role: "status", children: "\u601D\u8003\u80FD\u529B\u52A0\u8F7D\u4E2D\u2026" }) : null,
      capability?.error ? /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("span", { role: "alert", children: capability.error }) : null,
      row.model ? /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("button", { type: "button", className: "szgmc-btn", disabled: capability?.loading, onClick: onRetryCapability, children: "\u91CD\u8BD5/\u5237\u65B0\u601D\u8003\u80FD\u529B" }) : null
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("button", { type: "button", className: "szgmc-btn", disabled: !row.provider || loading, onClick: onLoad, "aria-label": `\u7B2C ${index + 1} \u6761\u5237\u65B0\u6A21\u578B`, children: "\u5237\u65B0\u6A21\u578B" }),
    /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("button", { type: "button", className: "szgmc-icon-btn", title: "\u4E0A\u79FB", disabled: index === 0, onClick: () => {
      onMove(-1);
    }, children: "\u2191" }),
    /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("button", { type: "button", className: "szgmc-icon-btn", title: "\u4E0B\u79FB", disabled: index === total - 1, onClick: () => {
      onMove(1);
    }, children: "\u2193" }),
    /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("button", { type: "button", className: "szgmc-icon-btn szgmc-icon-danger", title: "\u5220\u9664\u8FD9\u4E00\u6761", onClick: onRemove, children: "\u2715" })
  ] });
}
function ModelChain({
  useChainState,
  chainSave,
  chainReset,
  chainLoadModels,
  chainLoadCapabilities
}) {
  const state = useChainState((value) => value);
  const snapshot = state.data;
  const [rows, setRows] = (0, import_react.useState)(() => rowsOf(snapshot?.entries ?? []));
  const [dirty, setDirty] = (0, import_react.useState)(false);
  const revision = (0, import_react.useRef)(0);
  const markDirty = () => {
    revision.current++;
    setDirty(true);
  };
  const [localEnabled, setLocalEnabled] = (0, import_react.useState)(snapshot?.enabled ?? null);
  const [hydrated, setHydrated] = (0, import_react.useState)(false);
  if (!hydrated && snapshot !== null && snapshot !== void 0) {
    setHydrated(true);
    setRows(rowsOf(snapshot.entries));
    setLocalEnabled(snapshot.enabled);
  }
  const providerKey = rows.map((row) => row.provider).filter((value) => value.length > 0).join(",");
  const loadingKey = Object.entries(state.modelsLoading).filter(([, value]) => value === true).map(([key]) => key).join(",");
  const loadedKey = Object.keys(state.models).sort().join(",");
  (0, import_react.useEffect)(() => {
    for (const row of rows) {
      if (row.provider.length > 0 && state.models[row.provider] === void 0 && !state.modelsErrors?.[row.provider] && state.modelsLoading[row.provider] !== true) {
        chainLoadModels(row.provider);
      }
    }
  }, [providerKey, loadingKey, loadedKey]);
  const modelKey = JSON.stringify(rows.map((row) => [row.provider, row.model]));
  (0, import_react.useEffect)(() => {
    for (const row of rows) if (row.provider && row.model) void chainLoadCapabilities(row.provider, row.model);
  }, [modelKey, chainLoadCapabilities]);
  const enabled = localEnabled ?? snapshot?.enabled ?? false;
  const providers = snapshot?.providers ?? [];
  const sessions = snapshot?.sessions ?? [];
  const recent = snapshot?.recentSwitches ?? [];
  const mutate = (uid, patch) => {
    setRows((current) => current.map((row) => row.uid === uid ? { ...row, ...patch } : row));
    markDirty();
  };
  const remove = (uid) => {
    setRows((current) => current.filter((row) => row.uid !== uid));
    markDirty();
  };
  const move = (uid, delta) => {
    setRows((current) => {
      const index = current.findIndex((row) => row.uid === uid);
      const target = index + delta;
      if (index < 0 || target < 0 || target >= current.length) return current;
      const next = [...current];
      const [item] = next.splice(index, 1);
      next.splice(target, 0, item);
      return next;
    });
    markDirty();
  };
  return /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "szgmc-root", children: [
    /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "szgmc-head", children: [
      /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "szgmc-head-title", children: [
        /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("h2", { children: "\u591A\u6A21\u578B\u4F7F\u7528\u987A\u5E8F" }),
        /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("p", { children: "\u4E3B\u6A21\u578B\u300C\u989D\u5EA6\u4E0D\u8DB3 / \u9274\u6743\u5931\u6548 / \u88AB\u4E0A\u6E38\u62D2\u7EDD\u300D\u65F6\uFF0C\u6309\u4E0B\u9762\u987A\u5E8F\u81EA\u52A8\u5207\u5230\u4E0B\u4E00\u4E2A\u5907\u7528\u6A21\u578B\u3001\u672C\u8F6E\u7EE7\u7EED\u6267\u884C\uFF1B \u9650\u6D41\u4E0E\u8D85\u65F6\u8FD9\u7C7B\u4E34\u65F6\u6545\u969C\u4ECD\u7531\u7CFB\u7EDF\u81EA\u5DF1\u91CD\u8BD5\uFF0C\u4E0D\u4F1A\u56E0\u6B64\u964D\u7EA7\u5230\u5907\u7528\u6A21\u578B\u3002" })
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(
        "span",
        {
          className: `szgmc-badge${state.streaming ? " szgmc-badge-live" : ""}`,
          title: state.streaming ? "\u5B9E\u65F6\u63A8\u9001\u5DF2\u8FDE\u63A5" : "\u63A8\u9001\u65AD\u7EBF\uFF0C\u6B63\u5728\u8F6E\u8BE2\u515C\u5E95",
          children: state.streaming ? "\u25CF \u5B9E\u65F6" : "\u25CB \u8F6E\u8BE2"
        }
      )
    ] }),
    state.notice !== null && state.notice.length > 0 ? /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: "szgmc-notice", children: state.notice }) : null,
    state.error !== null && state.error.length > 0 ? /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "szgmc-error", children: [
      "\u8BFB\u53D6\u5931\u8D25\uFF1A",
      state.error
    ] }) : null,
    /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "szgmc-card", children: [
      /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("label", { className: "szgmc-switch", children: [
        /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(
          "input",
          {
            type: "checkbox",
            checked: enabled,
            onChange: (event) => {
              setLocalEnabled(event.target.checked);
              markDirty();
            }
          }
        ),
        /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("span", { children: "\u5F00\u542F\u300C\u989D\u5EA6\u4E0D\u8DB3\u65F6\u81EA\u52A8\u5207\u6362\u6A21\u578B\u300D" })
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: "szgmc-hint", children: enabled ? "\u5DF2\u5F00\u542F\uFF1A\u4E3B\u6A21\u578B\u300C\u6B64\u8DEF\u4E0D\u901A\u300D\u65F6\u6309\u4E0B\u9762\u987A\u5E8F\u5207\u6362\u3002\u5207\u6362\u53EA\u5F71\u54CD\u8FD0\u884C\u4E2D\u7684\u4F1A\u8BDD\u3001\u4E0D\u4FEE\u6539\u4F60\u7684\u6A21\u578B\u914D\u7F6E\uFF1B\u6BCF\u8F6E\u5F00\u59CB\u90FD\u4F1A\u5148\u56DE\u5230\u4E3B\u6A21\u578B\uFF08\u989D\u5EA6\u6062\u590D\u5373\u81EA\u7136\u56DE\u5F52\uFF09\u3002" : "\u5DF2\u5173\u95ED\uFF1A\u4E3B\u6A21\u578B\u4E0D\u53EF\u7528\u65F6\u5982\u5B9E\u62A5\u9519\uFF0C\u4E0D\u4F1A\u5207\u6362\u3002" })
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "szgmc-card", children: [
      /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "szgmc-card-head", children: [
        /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("span", { className: "szgmc-card-title", children: "\u5907\u7528\u94FE\uFF08\u6309\u987A\u5E8F\u4F7F\u7528\uFF09" }),
        /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "szgmc-card-actions", children: [
          /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("button", { type: "button", className: "szgmc-btn", onClick: () => {
            setRows((current) => [...current, makeRow()]);
            markDirty();
          }, children: "+ \u6DFB\u52A0\u4E00\u6761" }),
          /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(
            "button",
            {
              type: "button",
              className: "szgmc-btn szgmc-btn-primary",
              disabled: state.saving || !dirty,
              onClick: async () => {
                const savedRevision = revision.current;
                try {
                  if (await chainSave(enabled, entriesOf(rows)) && revision.current === savedRevision) setDirty(false);
                } catch {
                }
              },
              children: state.saving ? "\u4FDD\u5B58\u4E2D\u2026" : "\u4FDD\u5B58"
            }
          ),
          dirty ? /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(
            "button",
            {
              type: "button",
              className: "szgmc-btn",
              onClick: () => {
                setRows(rowsOf(snapshot?.entries ?? []));
                setLocalEnabled(snapshot?.enabled ?? false);
                setDirty(false);
              },
              children: "\u64A4\u9500\u6539\u52A8"
            }
          ) : null
        ] })
      ] }),
      rows.length === 0 ? /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: "szgmc-empty", children: "\u94FE\u4E3A\u7A7A\u3002\u6CA1\u6709\u5907\u7528\u6A21\u578B\u65F6\uFF0C\u5373\u4F7F\u5F00\u542F\u4E5F\u4E0D\u4F1A\u5207\u6362\u3002\u70B9\u300C\u6DFB\u52A0\u4E00\u6761\u300D\u5F00\u59CB\u914D\u7F6E\u3002" }) : /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: "szgmc-rows", children: rows.map((row, index) => /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(
        ChainRow,
        {
          row,
          index,
          total: rows.length,
          providers,
          models: state.models[row.provider] ?? [],
          loading: state.modelsLoading[row.provider] === true,
          capability: state.capabilities[JSON.stringify([row.provider, row.model])],
          onRetryCapability: () => {
            void chainLoadCapabilities(row.provider, row.model, true);
          },
          onChange: (patch) => {
            mutate(row.uid, patch);
          },
          onRemove: () => {
            remove(row.uid);
          },
          onMove: (delta) => {
            move(row.uid, delta);
          },
          onLoad: () => {
            chainLoadModels(row.provider, true);
          }
        },
        row.uid
      )) }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "szgmc-hint", children: [
        "\u5F53\u524D\u751F\u6548\uFF1A",
        (snapshot?.description ?? "").length > 0 ? snapshot?.description : "\uFF08\u7A7A\u94FE\uFF09",
        (snapshot?.updatedAt ?? "").length > 0 ? `\u3000\xB7\u3000\u6700\u8FD1\u4FDD\u5B58\uFF1A${formatTime(snapshot?.updatedAt ?? "")}` : ""
      ] })
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "szgmc-card", children: [
      /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "szgmc-card-head", children: [
        /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("span", { className: "szgmc-card-title", children: "\u8FD0\u884C\u6001" }),
        sessions.length > 0 ? /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("button", { type: "button", className: "szgmc-btn", onClick: () => {
          chainReset();
        }, children: "\u5168\u90E8\u5F52\u4F4D\u5230\u4E3B\u6A21\u578B" }) : null
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "szgmc-hint", children: [
        "\u7D2F\u8BA1\u5207\u6362 ",
        snapshot?.switchCount ?? 0,
        " \u6B21\u3002"
      ] }),
      sessions.length === 0 ? /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: "szgmc-empty", children: "\u5F53\u524D\u6CA1\u6709\u4F1A\u8BDD\u8DD1\u5728\u5907\u7528\u6A21\u578B\u4E0A\u3002" }) : /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("table", { className: "szgmc-table", children: [
        /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("thead", { children: /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("tr", { children: [
          /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("th", { children: "\u4F1A\u8BDD" }),
          /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("th", { children: "\u987A\u4F4D" }),
          /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("th", { children: "\u5F53\u524D\u6A21\u578B" }),
          /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("th", { children: "\u539F\u56E0" }),
          /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("th", { children: "\u5207\u6362\u65F6\u95F4" }),
          /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("th", {})
        ] }) }),
        /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("tbody", { children: sessions.map((row) => /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("tr", { children: [
          /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("td", { className: "szgmc-mono", children: row.sessionId.slice(0, 12) }),
          /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("td", { children: row.pendingIdx ? `\u6B63\u5728\u5C1D\u8BD5\u7B2C ${row.pendingIdx} \u6761` : `\u5DF2\u786E\u8BA4\u7B2C ${row.activeIdx} \u6761` }),
          /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("td", { className: "szgmc-mono", title: row.reasoningNote, children: row.pendingEntry ? `${row.pendingEntry.provider} / ${row.pendingEntry.model}\uFF08\u5F85\u786E\u8BA4\uFF09` : row.activeEntry === null ? "\u2014" : `${row.activeEntry.provider} / ${row.activeEntry.model}` }),
          /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("td", { children: row.lastCode.length > 0 ? row.lastCode : "\u2014" }),
          /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("td", { children: row.switchedAt > 0 ? formatTime(new Date(row.switchedAt).toISOString()) : "\u5F85\u8BF7\u6C42\u6210\u529F" }),
          /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("td", { children: /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("button", { type: "button", className: "szgmc-btn", onClick: () => {
            chainReset(row.sessionId);
          }, children: "\u5F52\u4F4D" }) })
        ] }, row.sessionId)) })
      ] }),
      recent.length > 0 ? /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("details", { className: "szgmc-details", children: [
        /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("summary", { children: [
          "\u6700\u8FD1\u5207\u6362\u8BB0\u5F55\uFF08",
          recent.length,
          "\uFF09"
        ] }),
        /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("table", { className: "szgmc-table", children: [
          /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("thead", { children: /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("tr", { children: [
            /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("th", { children: "\u65F6\u95F4" }),
            /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("th", { children: "\u539F\u6A21\u578B" }),
            /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("th", { children: "\u5207\u6362\u4E3A" }),
            /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("th", { children: "\u987A\u4F4D" }),
            /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("th", { children: "\u539F\u56E0" })
          ] }) }),
          /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("tbody", { children: recent.map((row, index) => /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("tr", { children: [
            /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("td", { children: formatTime(row.time) }),
            /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("td", { className: "szgmc-mono", children: row.from }),
            /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("td", { className: "szgmc-mono", children: row.to }),
            /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("td", { children: [
              "\u7B2C ",
              row.ordinal,
              " \u6761"
            ] }),
            /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("td", { title: [row.reason, row.message, row.reasoningNote].filter(Boolean).join("\n"), children: [
              row.classification ?? row.code,
              row.reason ? ` \xB7 ${row.reason}` : ""
            ] })
          ] }, `${row.time}-${String(index)}`)) })
        ] })
      ] }) : null
    ] })
  ] });
}

// src/client/index.ts
var name = "szg-model-chain";
var inject = ["slots"];
function apply(ctx) {
  const slots = ctx.get("slots");
  if (slots === void 0) {
    console.warn("[szg-model-chain] slots \u670D\u52A1\u7F3A\u5E2D\uFF0C\u8BBE\u7F6E\u9875\u672A\u6CE8\u518C");
    return;
  }
  const link = createChainLink();
  slots.inject("conversation.composer.dock", () => {
    slots.register({
      name: "conversation.composer.dock",
      id: "szg-model-chain-status",
      order: 20,
      label: "\u591A\u6A21\u578B\u4F7F\u7528\u987A\u5E8F",
      inject: () => ({ hooks: { chainState: link.state } })
    }, ChainBadge);
  });
  ctx.effect(() => () => {
    link.dispose();
  }, "szg-model-chain:host link");
  slots.inject("settings.section", () => {
    slots.register(
      {
        name: "settings.section",
        id: "szg-model-chain",
        // 排在其他设置页之后：这是运行期降级配置，不抢导航首位。
        order: 62,
        label: "\u591A\u6A21\u578B\u987A\u5E8F",
        inject: () => ({
          hooks: { chainState: link.state },
          chainSave: (enabled, entries) => link.save(enabled, entries),
          chainLoadCapabilities: (provider, model, force) => link.loadCapabilities(provider, model, force),
          chainReset: (sessionId) => {
            link.reset(sessionId);
          },
          chainLoadModels: (provider, force) => {
            link.loadModels(provider, force === true);
          }
        })
      },
      ModelChain
    );
  });
}

		return module.exports;
	}
});

