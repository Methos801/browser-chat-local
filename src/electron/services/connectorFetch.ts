/** Bound connector responses before the SDK decodes JSON or SSE. */
export function connectorFetch(endpoint: URL, configuredHeaders: Record<string, string>, maxBytes = 4 * 1024 * 1024) {
  return async (url: string | URL, init?: RequestInit): Promise<Response> => {
    const target = new URL(url);
    const headers = new Headers(init?.headers);
    if (target.origin !== endpoint.origin) {
      for (const [name, value] of Object.entries(configuredHeaders)) {
        if (headers.get(name) === value) headers.delete(name);
      }
    }
    const response = await fetch(target, { ...init, headers, redirect: "error" });
    if (Number(response.headers.get("content-length")) > maxBytes) {
      await response.body?.cancel();
      throw Error("Connector response exceeds the byte limit");
    }
    if (!response.body) return response;
    let received = 0;
    const bounded = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        received += chunk.byteLength;
        if (received > maxBytes) throw Error("Connector response exceeds the byte limit");
        controller.enqueue(chunk);
      },
    }));
    const result = new Response(bounded, {
      status: response.status, statusText: response.statusText, headers: response.headers,
    });
    Object.defineProperty(result, "url", { value: response.url });
    return result;
  };
}
