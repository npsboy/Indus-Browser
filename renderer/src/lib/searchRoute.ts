// The new tab page's search box asks the backend whether a query is a web search or a
// question for the chat (window.api.searchRouteRequest); this reads its answer.

export type SearchRoute = {
  routing: "web-search" | "ai-chat";
  chatTitle?: string;
};

export type ApiResponse = {
  error?: boolean;
  data?: unknown;
  status?: number;
  text?: string;
};

export function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timeoutId = window.setTimeout(() => {
      reject(new Error("Search route request timed out"));
    }, timeoutMs);

    promise.then(
      (value) => {
        window.clearTimeout(timeoutId);
        resolve(value);
      },
      (error) => {
        window.clearTimeout(timeoutId);
        reject(error);
      }
    );
  });
}

function parseSearchRouteJson(text: string): SearchRoute | null {
  const trimmed = text
    .trim()
    .replace(/^```(?:json)?/i, "")
    .replace(/```$/i, "")
    .trim();

  try {
    const parsed = JSON.parse(trimmed);
    return parseSearchRoute(parsed);
  } catch {
    const routingMatch = trimmed.match(/routing\s*[:=]\s*["']?(web-search|ai-chat)["']?/i);
    if (!routingMatch) return null;

    const chatTitleMatch = trimmed.match(/chatTitle\s*[:=]\s*["']([^"']+)["']/i);
    return {
      routing: routingMatch[1] as SearchRoute["routing"],
      chatTitle: chatTitleMatch?.[1],
    };
  }
}

export function parseSearchRoute(value: unknown): SearchRoute | null {
  if (!value) return null;

  if (typeof value === "string") {
    return parseSearchRouteJson(value);
  }

  if (typeof value !== "object") return null;

  const data = value as Record<string, unknown>;
  if (data.routing === "web-search" || data.routing === "ai-chat") {
    return {
      routing: data.routing,
      chatTitle: typeof data.chatTitle === "string" ? data.chatTitle : undefined,
    };
  }

  for (const key of ["reply", "output", "message", "content", "data"]) {
    const nested = parseSearchRoute(data[key]);
    if (nested) return nested;
  }

  return null;
}
