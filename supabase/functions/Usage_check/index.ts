import { serve } from "https://deno.land/std@0.203.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const supabase = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
);

// Each message the rewriter saw, on topic or not, counts as one question
const QUESTION_KINDS = ["question", "off_topic"];

/** How many questions this visitor, and everyone together, asked today (UTC). */
serve(async (req) => {
  try {
    if (req.headers.get("x-edge-secret") !== Deno.env.get("EDGE_FUNCTION_SECRET")) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 });
    }

    const { visitor } = await req.json();
    if (!visitor) {
      return new Response(JSON.stringify({ error: "Missing visitor" }), { status: 400 });
    }

    const since = new Date(new Date().toISOString().slice(0, 10)).toISOString();

    const [mine, all] = await Promise.all([
      supabase
        .from("usage_log")
        .select("*", { count: "exact", head: true })
        .eq("visitor", visitor)
        .in("kind", QUESTION_KINDS)
        .gte("created_at", since),
      supabase
        .from("usage_log")
        .select("*", { count: "exact", head: true })
        .in("kind", QUESTION_KINDS)
        .gte("created_at", since),
    ]);
    if (mine.error) throw mine.error;
    if (all.error) throw all.error;

    return new Response(JSON.stringify({ visitor_today: mine.count ?? 0, total_today: all.count ?? 0 }), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    console.error("Edge Function Error:", err);
    return new Response(JSON.stringify({ error: String(err) }), { status: 500 });
  }
});
