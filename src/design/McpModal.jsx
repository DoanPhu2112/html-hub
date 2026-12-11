// "Connect MCP (Claude Desktop & ChatGPT)" modal on /design/<slideId>.
import React, { useCallback, useEffect, useState } from "react";
import { hubApi } from "../editor/api.js";

export function McpModal({ mcpUrl, wsConnected, pluginConnected, onReconnectPlugin, onClose, notify }) {
  const [tokens, setTokens] = useState([]);
  const [skillsSummary, setSkillsSummary] = useState(null);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [tokenName, setTokenName] = useState("Claude Desktop");
  const [createdToken, setCreatedToken] = useState(null);
  const [copiedKey, setCopiedKey] = useState("");

  const endpoint = mcpUrl || `${window.location.origin}/mcp`;
  const isHttpLocal = endpoint.startsWith("http://");

  const loadTokens = useCallback(async () => {
    setLoading(true);
    const res = await hubApi.mcpTokens();
    if (res.ok) setTokens(res.data.tokens || []);
    setLoading(false);
  }, []);

  useEffect(() => {
    loadTokens();
    fetch("/api/mcp/skills", { credentials: "same-origin" })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!data?.skills) return;
        const active = data.skills.filter((s) => s.enabled);
        const auto = active.filter((s) => s.alwaysApply).length;
        const custom = active.filter((s) => !s.isBuiltin).length;
        setSkillsSummary({ active: active.length, auto, custom });
      })
      .catch(() => {});
  }, [loadTokens]);

  useEffect(() => {
    const onKey = (event) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const copyText = async (key, text) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((curr) => (curr === key ? "" : curr)), 2000);
    } catch {
      notify("Copy failed — select and copy manually.", "error");
    }
  };

  const createToken = async (event) => {
    event.preventDefault();
    if (creating) return;
    setCreating(true);
    const res = await hubApi.mcpCreateToken(tokenName.trim() || "Claude Desktop");
    setCreating(false);
    if (!res.ok) {
      notify(res.data.error || "Could not create token", "error");
      return;
    }
    setCreatedToken(res.data.token);
    await loadTokens();
  };

  const revokeToken = async (id, name) => {
    if (!window.confirm(`Revoke "${name}"? Any MCP client using it will stop working.`)) return;
    const res = await hubApi.mcpRevokeToken(id);
    if (!res.ok) {
      notify(res.data.error || "Could not revoke token", "error");
      return;
    }
    if (createdToken?.id === id) setCreatedToken(null);
    await loadTokens();
  };

  const tokenPlaceholder = createdToken?.token || "<PASTE_YOUR_TOKEN_HERE>";
  const claudeConfig = JSON.stringify({
    mcpServers: {
      "html-hub-penpot": {
        command: "npx",
        args: [
          "-y",
          "mcp-remote",
          endpoint,
          ...(isHttpLocal ? ["--allow-http"] : []),
          "--header",
          `Authorization: Bearer ${tokenPlaceholder}`,
        ],
      },
    },
  }, null, 2);

  const ready = wsConnected && pluginConnected;

  return (
    <div className="hh-modal-backdrop" onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="hh-modal wide hh-mcp-modal" role="dialog" aria-modal="true" aria-labelledby="hh-mcp-title">
        <div className="hh-mcp-head">
          <h2 id="hh-mcp-title">Connect MCP (Claude Desktop &amp; ChatGPT)</h2>
          <button type="button" className="hh-link hh-chat-close" onClick={onClose} aria-label="Close">✕</button>
        </div>

        <div className={`hh-mcp-status${ready ? " ok" : ""}`}>
          <span className={`hh-mcp-dot${ready ? " on" : ""}`} aria-hidden="true" />
          <div className="hh-mcp-status-text">
            <strong>{ready ? "This design tab is ready for MCP" : wsConnected ? "Waiting for Penpot plugin…" : "Connecting bridge…"}</strong>
            <span className="hh-muted hh-small">
              {ready
                ? "Claude Desktop or ChatGPT can now read, screenshot, and edit this open canvas live."
                : "Keep this tab open so your MCP client can inspect and edit the live canvas."}
            </span>
          </div>
          {!pluginConnected && (
            <button type="button" className="hh-btn" onClick={onReconnectPlugin}>Reconnect</button>
          )}
        </div>

        {skillsSummary && (
          <section className="hh-mcp-section">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <div>
                <strong>UI Design Skills ({skillsSummary.active} active)</strong>
                <div className="hh-muted hh-small">
                  {skillsSummary.auto} auto-applied on connect · {skillsSummary.custom} custom team skill(s) · available via MCP Prompts, Resources &amp; <code>get_ui_skill</code>.
                </div>
              </div>
              <a className="hh-btn" href="/#ui-skills" target="_blank" rel="noopener noreferrer">Manage UI skills ↗</a>
            </div>
          </section>
        )}

        <section className="hh-mcp-section">
          <h3>1. Quick connect — ChatGPT &amp; Claude Custom Connectors (OAuth 2.1)</h3>
          <p className="hh-muted hh-small">
            Paste this MCP URL and choose <strong>OAuth</strong> when adding a custom connector. Your browser will sign in with your normal HTML Hub account.
          </p>
          <div className="hh-mcp-copy-row">
            <input readOnly value={endpoint} onFocus={(e) => e.target.select()} aria-label="MCP Server URL" />
            <button type="button" className="hh-btn hh-btn-primary" onClick={() => copyText("url", endpoint)}>
              {copiedKey === "url" ? "Copied" : "Copy URL"}
            </button>
          </div>
          <ul className="hh-mcp-steps hh-small hh-muted">
            <li><strong>Claude Desktop / Claude.ai:</strong> Settings → Connectors → Add custom connector → paste URL.</li>
            <li><strong>ChatGPT:</strong> Settings → Apps &amp; Connectors (Developer Mode) → Create / Add custom MCP → paste URL → Authentication: OAuth.</li>
          </ul>
        </section>

        <section className="hh-mcp-section">
          <h3>2. Claude Desktop config (<code>claude_desktop_config.json</code> / local dev)</h3>
          <p className="hh-muted hh-small">
            If your Claude Desktop uses <code>claude_desktop_config.json</code> instead of Connectors (or on <code>localhost</code>), create a personal token and copy the snippet below.
          </p>
          <form className="hh-mcp-token-form" onSubmit={createToken}>
            <input
              type="text"
              value={tokenName}
              onChange={(e) => setTokenName(e.target.value)}
              maxLength={80}
              placeholder="Token label (e.g. Work Laptop)"
              aria-label="Token label"
            />
            <button type="submit" className="hh-btn" disabled={creating}>
              {creating ? "Creating…" : "Create token"}
            </button>
          </form>

          {createdToken && (
            <div className="hh-mcp-created">
              <p className="hh-small"><strong>Copy this token now</strong> — it will not be shown again:</p>
              <div className="hh-mcp-copy-row">
                <input readOnly value={createdToken.token} onFocus={(e) => e.target.select()} aria-label="Created MCP token" />
                <button type="button" className="hh-btn" onClick={() => copyText("tok", createdToken.token)}>
                  {copiedKey === "tok" ? "Copied" : "Copy token"}
                </button>
              </div>
            </div>
          )}

          <div className="hh-mcp-code-wrap">
            <pre className="hh-mcp-code">{claudeConfig}</pre>
            <button type="button" className="hh-btn hh-mcp-code-copy" onClick={() => copyText("cfg", claudeConfig)}>
              {copiedKey === "cfg" ? "Copied" : "Copy JSON"}
            </button>
          </div>

          <div className="hh-mcp-tokens">
            <strong className="hh-small">Active connections &amp; tokens ({tokens.length})</strong>
            {loading ? (
              <p className="hh-muted hh-small">Loading…</p>
            ) : tokens.length === 0 ? (
              <p className="hh-muted hh-small">No active tokens yet.</p>
            ) : (
              <ul>
                {tokens.map((item) => (
                  <li key={item.id}>
                    <div>
                      <strong>{item.name}</strong>
                      <span className="hh-muted hh-small"> · {item.kind === "oauth" ? "OAuth" : "PAT"} · <code>{item.prefix}…</code></span>
                    </div>
                    <button type="button" className="hh-link hh-small" onClick={() => revokeToken(item.id, item.name)}>Revoke</button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
