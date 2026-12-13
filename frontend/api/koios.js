// Relay for the hosted console: the browser cannot call Koios directly (its
// responses carry no CORS headers), and Mesh sends "Authorization: Bearer
// undefined" without a token, which Koios rejects. So the relay forwards the
// request to the public preprod Koios API without any authorization header.
// It serves only preprod chain data, nothing private.
export default async function handler(req, res) {
  const url = new URL(req.url, "http://relay.local");
  const path = url.searchParams.get("path") ?? "";
  url.searchParams.delete("path");
  if (!/^[a-z0-9_/]+$/i.test(path)) {
    res.status(400).send("bad path");
    return;
  }
  const headers = { accept: req.headers.accept ?? "application/json" };
  let body;
  if (req.method !== "GET" && req.method !== "HEAD") {
    headers["content-type"] = req.headers["content-type"] ?? "application/json";
    body = typeof req.body === "string" || Buffer.isBuffer(req.body) ? req.body : JSON.stringify(req.body ?? {});
  }
  const upstream = await fetch(`https://preprod.koios.rest/api/v1/${path}${url.search}`, {
    method: req.method,
    headers,
    body,
  });
  res.status(upstream.status);
  const type = upstream.headers.get("content-type");
  if (type) res.setHeader("content-type", type);
  res.setHeader("cache-control", "no-store");
  res.send(Buffer.from(await upstream.arrayBuffer()));
}
