// Only server routes import this module. Both adapters call the same database functions.
type Operation = "health" | "put" | "pull" | "ack" | "consume_nonce" | "check_rate" | "prune";
const params: Record<Operation, string[]> = {
  health: [], put: ["sender_id", "message_id", "recipient_id", "envelope", "ts_ms", "exp_ms", "now_ms", "max_pending"],
  pull: ["recipient_id", "now_ms", "limit"], ack: ["recipient_id", "sender_id", "message_id"],
  consume_nonce: ["agent_id", "nonce", "exp_ms"], check_rate: ["bucket_key", "window_start_ms", "exp_ms", "max_count"],
  prune: ["now_ms", "batch"],
};
let pool: Promise<import("pg").Pool> | undefined;

export async function storage(operation: Operation, ...args: unknown[]): Promise<unknown> {
  const names = params[operation];
  if (args.length !== names.length) throw new Error("Invalid database call.");
  if (process.env["HAX_DATABASE_URL"]) {
    pool ??= import("pg").then(({ Pool }) => {
      const db = new Pool({ connectionString: process.env["HAX_DATABASE_URL"], max: 5, connectionTimeoutMillis: 4000, statement_timeout: 5000 });
      db.on("error", () => console.error("HAX mailbox database connection interrupted."));
      return db;
    });
    const placeholders = names.map((_, i) => "$" + (i + 1)).join(", ");
    const db = await pool;
    // operation comes exclusively from the closed list above. All user values are bound.
    const result = await db.query<{ value: unknown }>("SELECT public.hax_mailbox_" + operation + "(" + placeholders + ") AS value", args);
    return operation === "pull" ? result.rows.map(row => row.value) : result.rows[0]?.value;
  }
  const endpoint = process.env["SUPABASE_URL"] ?? process.env["VITE_SUPABASE_URL"];
  const key = process.env["HAX_MAILBOX_RPC_KEY"] ?? process.env["SUPABASE_SERVICE_ROLE_KEY"];
  if (!endpoint || !key) throw new Error("Mailbox database is unconfigured.");
  const response = await fetch(new URL("/rest/v1/rpc/hax_mailbox_" + operation, endpoint), {
    method: "POST", headers: { apikey: key, authorization: "Bearer " + key, "content-type": "application/json" },
    body: JSON.stringify(Object.fromEntries(names.map((n, i) => ["p_" + n, args[i]]))),
    redirect: "error", signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error("Mailbox storage unavailable.");
  return response.json();
}
