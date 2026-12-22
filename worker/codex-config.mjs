// Keep exec (including warm fallback) and the persistent app server in sync.
export function codexConfigArgs(env) {
  const args = [
    "-c",
    'plugins."google-calendar@openai-curated".enabled=true',
    "-c",
    "sandbox_workspace_write.network_access=true",
    "-c",
    'web_search="disabled"',
  ];
  // Codex 0.179.0 reads the remote plugin catalog during turn preparation.
  if (env?.RELAY_CODEX_TOOL_SUGGEST !== "on")
    args.push("-c", "features.tool_suggest=false");
  return args;
}
