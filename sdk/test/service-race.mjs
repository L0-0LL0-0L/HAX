// Local disposable-key concurrency helper; no network or funds.
import { parentPort, workerData } from "node:worker_threads";
import { HaxAgent } from "../dist/sdk/node.js";
import { ServiceClient } from "../dist/sdk/service-client.js";
const agent = await HaxAgent.restore(workerData.identity);
const delivered = [];
agent.deliver = async (envelope) => {
  delivered.push(envelope.sig);
  return { result: "accepted", id: envelope.id };
};
const client = new ServiceClient(agent, workerData.manifest, workerData.path);
parentPort.postMessage({ ready: true });
parentPort.once("message", async () => {
  try {
    await client.request(workerData.jobId, workerData.terms, workerData.payer);
    parentPort.postMessage({
      ok: true,
      delivered,
      saved: client.get(workerData.jobId).envelope.sig,
    });
  } catch {
    parentPort.postMessage({ ok: false, delivered });
  } finally {
    client.db.close();
    parentPort.close();
  }
});

