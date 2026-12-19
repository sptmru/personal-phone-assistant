import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';

const root = new URL('../../', import.meta.url);
const read = path => readFile(new URL(path, root), 'utf8');
const readJson = async path => JSON.parse(await read(path));

test('all six approved documents are present and all requirement IDs have a trace', async () => {
  const originals = await readdir(new URL('docs/moving-to-gpt-live/', root));
  assert.deepEqual(originals.sort(), ['AGENTS.md', 'ARCHITECTURE.md', 'CODEX_PROMPT.md', 'CONTEXT.md',
    'IMPLEMENTATION_PLAN.md', 'PRD.md']);
  const trace = await read('docs/contracts/requirements.md');
  const ids = [...trace.matchAll(/^\| \[(R\d{2})\]/gm)].map(match => match[1]);
  assert.deepEqual(ids, Array.from({ length: 78 }, (_, index) => `R${String(index + 1).padStart(2, '0')}`));
});

test('legacy fixture retains six tools, their auth metadata and matching response envelopes', async () => {
  const fixture = await readJson('docs/contracts/legacy-mcp/fixtures.json');
  assert.equal(fixture.source, 'ad54e0f95ca7d8190fea111e241f17fbda13d58e');
  assert.deepEqual(fixture.toolsList, fixture.readerToolsList);
  assert.deepEqual(fixture.toolsList.tools.map(tool => tool.name), ['create_call_task', 'get_call_task',
    'get_call_result', 'get_call_transcript', 'list_call_tasks', 'cancel_call_task']);
  const create = fixture.toolsList.tools[0];
  assert.deepEqual(create.inputSchema.required, ['targetNumber', 'objective', 'successCriteria', 'authority', 'idempotencyKey']);
  assert.deepEqual(create._meta.securitySchemes, [{ type: 'oauth2', scopes: ['calls:write'] }]);
  assert.equal(fixture.http.unauthenticated.status, 401);
  assert.equal(fixture.http.forbiddenOrigin.status, 403);
  for (const result of Object.values(fixture.results)) {
    if (result.structuredContent) assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  }
  assert.equal(fixture.results.cancelledResult.structuredContent.result.outcome, 'cancelled');
  assert.equal(fixture.results.completedResult.structuredContent.result.evidence.length, 1);
});

function assertRefs(value, root) {
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (key !== '$ref') { assertRefs(child, root); continue; }
    assert.match(child, /^#\//);
    const target = child.slice(2).split('/').reduce((node, part) => node?.[part], root);
    assert.ok(target, `Missing schema reference ${child}`);
  }
}

test('REST, configuration and event schema references resolve locally', async () => {
  const contract = await readJson('docs/contracts/openapi.json');
  const config = await readJson('docs/contracts/configuration.schema.json');
  const observations = await readJson('docs/contracts/live-observations.schema.json');
  for (const spec of [contract, config, observations]) assertRefs(spec, spec);
  assert.deepEqual(contract.components.schemas.CreateTask.required, ['objective']);
  assert.deepEqual(contract.security, [{ bearerAuth: [] }]);
  const names = Object.values(contract.paths).flatMap(methods => Object.values(methods).map(value => value.operationId));
  assert.equal(new Set(names).size, names.length);
  const namesInSpec = observations.oneOf.map(branch => branch.properties.type.const);
  assert.ok(namesInSpec.includes('inbound_media'));
  assert.ok(namesInSpec.includes('outbound_answered'));
  assert.equal(JSON.stringify(observations).includes('"digit"'), false);
});
