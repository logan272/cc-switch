// 透明日志代理：Claude Code -> (8899 本代理, 记录每条 HTTP) -> cc-switch(15721) -> 上游
// 逐请求记录：时间 | 角色(MAIN/SUB:id) | 请求model | 响应model | 状态 | path
const http = require("http");

const UPSTREAM_HOST = "127.0.0.1";
const UPSTREAM_PORT = 15721;
const LISTEN_PORT = 8899;

function reqModel(body) {
  try {
    const j = JSON.parse(body);
    return j.model || "?";
  } catch {
    return "?";
  }
}
function isSubagentBody(body) {
  return body.includes("cc_is_subagent=true");
}
// 从响应里提取 message.model（SSE message_start 或非流式 JSON）
function respModel(buf) {
  const s = buf.toString("utf8");
  let m = s.match(/"type"\s*:\s*"message_start"[\s\S]*?"model"\s*:\s*"([^"]+)"/);
  if (m) return m[1];
  m = s.match(/"model"\s*:\s*"([^"]+)"/);
  return m ? m[1] : "?";
}

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks).toString("utf8");
    const agentId = req.headers["x-claude-code-agent-id"];
    const role = agentId ? `SUB:${String(agentId).slice(0, 8)}` : "MAIN";
    const sub = agentId || isSubagentBody(body) ? "subagent" : "main";
    const rm = reqModel(body);

    const opts = {
      host: UPSTREAM_HOST,
      port: UPSTREAM_PORT,
      path: req.url,
      method: req.method,
      headers: { ...req.headers, host: `${UPSTREAM_HOST}:${UPSTREAM_PORT}` },
    };
    const up = http.request(opts, (upRes) => {
      const respChunks = [];
      res.writeHead(upRes.statusCode, upRes.headers);
      upRes.on("data", (c) => {
        respChunks.push(c);
        res.write(c);
      });
      upRes.on("end", () => {
        res.end();
        const rmodel = respModel(Buffer.concat(respChunks));
        const t = new Date().toISOString().slice(11, 19);
        // 仅记录 messages 请求（过滤掉 count_tokens 等噪声可按需调整）
        if (req.url.includes("/v1/messages")) {
          console.log(
            `${t} | ${role.padEnd(12)} | ${sub.padEnd(8)} | req=${rm} | resp=${rmodel} | ${upRes.statusCode} | ${req.url}`,
          );
        }
      });
    });
    up.on("error", (e) => {
      res.writeHead(502);
      res.end("logproxy upstream error: " + e.message);
      console.log(`ERR ${e.message}`);
    });
    up.end(Buffer.from(body));
  });
});
server.listen(LISTEN_PORT, "127.0.0.1", () =>
  console.log(`logproxy on 127.0.0.1:${LISTEN_PORT} -> cc-switch ${UPSTREAM_HOST}:${UPSTREAM_PORT}`),
);
