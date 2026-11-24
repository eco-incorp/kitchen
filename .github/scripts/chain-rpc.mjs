// Public endpoints never receive the Alchemy credential.
export function rpcUrl(chain, apiKey) {
  if (chain.publicRpc !== undefined) {
    if (chain.alchemy !== undefined) throw new Error("choose one RPC provider");
    const endpoint = new URL(chain.publicRpc);
    if (
      endpoint.protocol !== "https:" ||
      endpoint.username ||
      endpoint.password ||
      endpoint.search ||
      endpoint.hash
    )
      throw new Error("public RPC must be an unauthenticated HTTPS URL");

    return chain.publicRpc;
  }
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(chain.alchemy ?? ""))
    throw new Error("invalid Alchemy network slug");
  if (!apiKey) throw new Error("ALCHEMY_API_KEY is required");

  return `https://${chain.alchemy}.g.alchemy.com/v2/${apiKey}`;
}
