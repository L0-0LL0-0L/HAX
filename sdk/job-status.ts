import type { Envelope, SignedCard } from "./node.js";
import type { HaxAgent } from "./node.js";
import type { DatabaseSync } from "node:sqlite";

export type JobStatus = {
  kind: "paper_status_v1";
  requestId: string;
  queryId: string;
  state: "unknown" | "accepted" | "running" | "completed";
  observedAt: number;
  start?: number;
  end?: number;
  soldAtoms?: string;
  fills?: number;
};
export function statusReply(
  db: DatabaseSync,
  agent: HaxAgent,
  peer: SignedCard,
  request: Envelope,
  body: string,
): Envelope | null {
  let q;
  try {
    q = JSON.parse(body);
  } catch {
    return null;
  }
  if (q?.kind !== "paper_status_request_v1") return null;
  if (typeof q.requestId !== "string" || !/^[a-f0-9]{32}$/.test(q.requestId))
    return null;
  const key = request.from + "/" + request.id;
  const existing = db
    .prepare("SELECT response FROM status_replies WHERE id=?")
    .get(key);
  if (existing) return JSON.parse(String(existing["response"]));
  const row = db
    .prepare("SELECT state FROM orders WHERE id=?")
    .get(request.from + "/" + q.requestId);
  const now = Date.now();
  let result: JobStatus = {
    kind: "paper_status_v1",
    requestId: q.requestId,
    queryId: request.id,
    state: "unknown",
    observedAt: now,
  };
  if (row) {
    const s = JSON.parse(String(row["state"]));
    result = {
      ...result,
      state:
        now >= s.end ? "completed" : s.lastTick < 0 ? "accepted" : "running",
      start: s.start,
      end: s.end,
      soldAtoms: s.iris.sold,
      fills: s.fills,
    };
  }
  const response = agent.seal(
    peer,
    { kind: "text", body: JSON.stringify(result) },
    300,
  );
  db.prepare(
    "INSERT OR IGNORE INTO status_replies(id,response,expiry) VALUES(?,?,?)",
  ).run(key, JSON.stringify(response), response.exp);
  return JSON.parse(
    String(
      db.prepare("SELECT response FROM status_replies WHERE id=?").get(key)![
        "response"
      ],
    ),
  );
}
