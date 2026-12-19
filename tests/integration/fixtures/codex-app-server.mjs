import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const log = (line) => appendFileSync(join(process.env.CODEX_HOME, "wire-test"), `${line}\n`);
const send = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`);
const active = {
  thread: { id: "fixture-thread" }, cwd: process.cwd(), approvalPolicy: "never",
  sandbox: { type: "readOnly", networkAccess: false }, instructionSources: [],
};
let turn = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  log(method);
  if (id === undefined) continue;
  const reply = (result) => send({ id, result });
  switch (method) {
    case "initialize":
      mkdirSync(join(process.env.CODEX_HOME, "skills", ".system"), { recursive: true });
      reply({ userAgent: "ppa_v2/0.179.0 fixture", codexHome: process.env.CODEX_HOME });
      break;
    case "account/read":
      reply({ account: { type: "chatgpt" } });
      break;
    case "mcpServerStatus/list":
      reply({ data: [], nextCursor: null });
      break;
    case "thread/start":
      reply(active);
      break;
    case "thread/resume":
      if (params.threadId !== active.thread.id)
        send({ id, error: { code: -32600, message: "no rollout found" } });
      else reply(active);
      break;
    case "turn/start": {
      const current = `turn-${++turn}`;
      const input = JSON.parse(params.input[0].text);
      const item = (turnId, quote, evidence_id) => send({
        method: "item/completed", params: {
          threadId: active.thread.id, turnId,
          item: { type: "agentMessage", phase: "final_answer", text: JSON.stringify({ quote, evidence_id }) },
        },
      });
      const complete = (turnId) => send({ method: "turn/completed", params: {
        threadId: active.thread.id, turn: { id: turnId, status: "completed" },
      } });
      reply({ turn: { id: current } });
      item("stale-turn", "different turn", input.evidence[0].id);
      complete("stale-turn");
      if (input.objective !== "wait for interrupt") {
        item(current, input.evidence[0].text, input.evidence[0].id);
        complete(current);
      }
      break;
    }
    case "turn/interrupt":
      reply({});
      break;
    default:
      send({ id, error: { code: -32601 } });
  }
}
