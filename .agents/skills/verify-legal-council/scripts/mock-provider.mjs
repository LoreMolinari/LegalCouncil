#!/usr/bin/env node
// Mock OpenAI-compatible chat-completions server for Legal Council verification.
// Answers POST /chat/completions with a Server-Sent Events stream of canned
// Italian act content so a real run drives the real orchestrator, state machine,
// transcripts and cost events with no external provider. Reports a per-call cost
// in the x-litellm-response-cost header. Accepts --port <n> or MOCK_PORT.
import http from 'node:http';

const port = Number(process.argv[process.argv.indexOf('--port') + 1] ?? process.env.MOCK_PORT ?? 4099);
let calls = 0;

const CONTENT = [
  "FATTI: Con contratto del 15/01/2024 il convenuto non ha adempiuto alle obbligazioni pattuite; l'attore ha richiesto la condanna al pagamento delle somme dovute.",
  '',
  "DIRITTO: Sussiste la responsabilità contrattuale del convenuto ai sensi dell'art. 1218 c.c.; l'inadempimento è imputabile e non è stata provata alcuna causa di esonero.",
  '',
  "MOTIVAZIONE: Le prove acquisite confermano l'inadempimento; le deduzioni del convenuto non trovano riscontro negli atti.",
  '',
  'DISPOSITIVO: Il tribunale accoglie la domanda e condanna il convenuto al risarcimento del danno.',
].join('\n');

const server = http.createServer((req, res) => {
  calls += 1;
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let model = 'mock-model';
    try {
      const parsed = JSON.parse(body);
      if (parsed?.model) model = parsed.model;
    } catch {}

    if (!req.url?.endsWith('/chat/completions') || req.method !== 'POST') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }

    const stream = String(body).includes('"stream":true');
    if (!stream) {
      res.writeHead(200, { 'Content-Type': 'application/json', 'x-litellm-response-cost': '0.002' });
      res.end(
        JSON.stringify({
          id: `chatcmpl-mock-${calls}`,
          object: 'chat.completion',
          model,
          choices: [{ index: 0, message: { role: 'assistant', content: CONTENT }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1200, completion_tokens: 300, total_tokens: 1500 },
        }),
      );
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'x-litellm-response-cost': '0.002',
    });
    const chunk = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
    for (let i = 0; i < CONTENT.length; i += 40) {
      chunk({
        id: `chatcmpl-mock-${calls}`,
        object: 'chat.completion.chunk',
        model,
        choices: [{ index: 0, delta: { content: CONTENT.slice(i, i + 40) }, finish_reason: null }],
      });
    }
    chunk({
      id: `chatcmpl-mock-${calls}`,
      object: 'chat.completion.chunk',
      model,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1200, completion_tokens: 300, total_tokens: 1500 },
    });
    res.write('data: [DONE]\n\n');
    res.end();
  });
});

server.listen(port, '127.0.0.1', () => {
  console.log(`mock streaming provider on http://127.0.0.1:${port}`);
});
