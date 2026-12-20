import { NextRequest, NextResponse } from "next/server";
import { callEdgeFunction, visitorId } from "../edge";

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "";

const MAX_QUERY_LENGTH = 500;
const MAX_CONTEXT_CHUNKS = 10;
const MAX_CHUNK_LENGTH = 6000;
const MAX_DOCS = 60;
const MAX_HISTORY_TURNS = 3;
const MAX_HISTORY_ANSWER_LENGTH = 1000;

// Questions allowed per day (UTC): per visitor, and for everyone together as a backstop on cost
const DAILY_LIMIT_PER_VISITOR = 15;
const DAILY_LIMIT_TOTAL = 300;

// How OpenAI and Cohere report that a usage or spending limit was reached
const LIMIT_ERROR = /\b429\b|quota|rate.?limit|insufficient|exceeded|trial/i;

/** Conversation history is optional; when sent, it's at most 3 short question–answer pairs. */
function isValidHistory(history: unknown): boolean {
  if (history === undefined) return true;
  return (
    Array.isArray(history) &&
    history.length <= MAX_HISTORY_TURNS &&
    history.every(
      (turn) =>
        typeof turn?.question === "string" &&
        turn.question.length <= MAX_QUERY_LENGTH &&
        typeof turn?.answer === "string" &&
        turn.answer.length <= MAX_HISTORY_ANSWER_LENGTH
    )
  );
}

/** Only the four pipeline functions can be called, with inputs the size the site really sends. */
function isValidRequest(functionName: string, body: Record<string, unknown>): boolean {
  if (typeof body.query !== "string" || !body.query.trim() || body.query.length > MAX_QUERY_LENGTH) return false;
  switch (functionName) {
    case "Query_rewriter":
      return isValidHistory(body.history);
    case "Document_retriever":
      return true;
    case "Chunk_retriever":
      return Array.isArray(body.docs) && body.docs.length <= MAX_DOCS && typeof body.top_k === "number" && body.top_k <= MAX_CONTEXT_CHUNKS;
    case "Generator":
      return (
        Array.isArray(body.context) &&
        body.context.length <= MAX_CONTEXT_CHUNKS &&
        body.context.every((chunk) => typeof chunk?.content === "string" && chunk.content.length <= MAX_CHUNK_LENGTH && String(chunk?.title ?? "").length <= MAX_QUERY_LENGTH)
      );
    default:
      return false;
  }
}

/** Logging must never break the answer, so its failures are only printed. */
async function logEvent(event: { visitor: string; kind: string; conversation_id: string | null; question?: unknown; answer?: unknown; detail?: string }) {
  try {
    const res = await callEdgeFunction("Log_event", event);
    if (!res.ok) console.error("[api/invoke] Log_event failed:", res.status);
  } catch (err) {
    console.error("[api/invoke] Log_event failed:", err);
  }
}

/**
 * Which daily limit, if any, this visitor has reached. If the count can't be read,
 * the question goes through: a broken counter shouldn't take the site down.
 */
async function dailyLimitReached(visitor: string): Promise<"visitor" | "total" | null> {
  try {
    const res = await callEdgeFunction("Usage_check", { visitor });
    if (!res.ok) {
      console.error("[api/invoke] Usage_check failed:", res.status);
      return null;
    }
    const { visitor_today, total_today } = (await res.json()) as { visitor_today: number; total_today: number };
    if (visitor_today >= DAILY_LIMIT_PER_VISITOR) return "visitor";
    if (total_today >= DAILY_LIMIT_TOTAL) return "total";
    return null;
  } catch (err) {
    console.error("[api/invoke] Usage_check failed:", err);
    return null;
  }
}

/** What a successful call means in the log. Retrieval steps in between aren't logged. */
function successKind(functionName: string, data: unknown): string | null {
  if (functionName === "Query_rewriter") return (data as { on_topic?: boolean } | null)?.on_topic === false ? "off_topic" : "question";
  if (functionName === "Document_retriever") return Array.isArray(data) && data.length === 0 ? "no_documents" : null;
  if (functionName === "Generator") return "answered";
  return null;
}

export async function POST(req: NextRequest) {
  try {
    const { functionName, body, conversationId } = (await req.json()) as {
      functionName?: string;
      body?: Record<string, unknown>;
      conversationId?: unknown;
    };

    if (!functionName || !body) {
      return NextResponse.json(
        { error: "Missing functionName or body" },
        { status: 400 }
      );
    }

    if (!supabaseUrl || !supabaseAnonKey) {
      return NextResponse.json(
        { error: "Missing NEXT_PUBLIC_SUPABASE_URL or NEXT_PUBLIC_SUPABASE_ANON_KEY" },
        { status: 500 }
      );
    }

    if (!isValidRequest(functionName, body)) {
      return NextResponse.json({ error: "Invalid request" }, { status: 400 });
    }

    const visitor = visitorId(req);
    const conversation_id = typeof conversationId === "string" && /^[\w-]{1,64}$/.test(conversationId) ? conversationId : null;

    // Every question starts at the rewriter, so that's where the daily limit is checked
    if (functionName === "Query_rewriter") {
      const reached = await dailyLimitReached(visitor);
      if (reached) {
        await logEvent({ visitor, kind: "daily_limit", conversation_id, question: body.query, detail: reached });
        return NextResponse.json({ error: "Daily question limit reached", code: "daily_limit", scope: reached }, { status: 429 });
      }
    }

    const res = await callEdgeFunction(functionName, body);
    const data = await res.json().catch(() => null);

    if (!res.ok) {
      const detail = `${functionName}: ${String((data && typeof data === "object" && "error" in data ? (data as { error: unknown }).error : null) ?? res.statusText)}`;
      if (LIMIT_ERROR.test(detail)) {
        await logEvent({ visitor, kind: "limit_hit", conversation_id, question: body.query, detail });
        return NextResponse.json({ error: "A usage limit was reached", code: "limit" }, { status: 503 });
      }
      await logEvent({ visitor, kind: "error", conversation_id, question: body.query, detail });
      return NextResponse.json(
        { error: (data && typeof data === "object" && "error" in data ? (data as { error: string }).error : null) ?? res.statusText ?? "Request failed", status: res.status },
        { status: res.status }
      );
    }

    const kind = successKind(functionName, data);
    if (kind) {
      const answer = kind === "answered" ? (data as { answer?: unknown } | null)?.answer : undefined;
      await logEvent({ visitor, kind, conversation_id, question: body.query, answer });
    }

    return NextResponse.json(data);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
