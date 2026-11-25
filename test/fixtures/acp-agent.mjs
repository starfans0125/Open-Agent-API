// Local Agent Client Protocol (v1) fixture for Open Agent API tests.
// It speaks JSON-RPC 2.0 over stdio only, never calls a model and never uses the network.
// Behaviour is selected by the first argument (or per turn by a MODE:<name> prompt marker);
// protocol observations are appended to .acp-fixture.log in the working directory so tests can
// assert what the client sent.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const mode = process.argv[2] ?? 'stream';
const modelFixture = mode.startsWith('models');
const statePath = path.join(process.cwd(), '.acp-fixture.json');
const log = (line) => appendFileSync(path.join(process.cwd(), '.acp-fixture.log'), `${line}\n`);
const frame = (message) => JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n';
const send = (message) => process.stdout.write(frame(message));
const update = (sessionId, value) =>
  send({ method: 'session/update', params: { sessionId, update: value } });
const say = (sessionId, text, kind = 'agent_message_chunk') =>
  update(sessionId, { sessionUpdate: kind, content: { type: 'text', text } });
const load = () =>
  existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : { sessions: {} };
const save = (state) => writeFileSync(statePath, JSON.stringify(state));

let seq = 0;
let subagentsAdvertised = false;
let model = 'fixture-small';
const outgoing = new Map();
const prompts = new Map();
const ask = (method, params, write = send) =>
  new Promise((resolve) => {
    const id = `fixture-${++seq}`;
    outgoing.set(id, resolve);
    write({ id, method, params });
  });
const modelOption = () => ({
  id: 'model',
  name: 'Model',
  category: 'model',
  type: 'select',
  currentValue: model,
  options: [
    {
      group: 'fixture',
      name: 'Fixture models',
      options: [
        { value: 'fixture-small', name: 'Small' },
        { value: 'fixture-large', name: 'Large' },
      ],
    },
  ],
});

if (mode === 'garbage') process.stdout.write('this is not a JSON-RPC message\n');
if (mode === 'stubborn') {
  // Ignore EOF and SIGTERM and keep the event loop alive: only SIGKILL can stop this agent.
  process.on('SIGTERM', () => log('sigterm-ignored'));
  setInterval(() => {}, 1_000);
}
log(`started:${mode}:${process.pid}`);

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (line) void handle(JSON.parse(line));
  }
});
process.stdin.on('end', () => {
  log('stdin-closed');
  if (mode !== 'stubborn') process.exit(0);
});

async function handle(message) {
  if (message.id !== undefined && message.method === undefined) {
    const resolve = outgoing.get(message.id);
    outgoing.delete(message.id);
    resolve?.(message);
    return;
  }
  const { id, method, params = {} } = message;
  const reply = (result) => send({ id, result });
  const error = (code, text) => send({ id, error: { code, message: text } });
  if (method === 'initialize') {
    subagentsAdvertised = params.clientCapabilities?.subagents !== undefined;
    log(
      `initialize:${params.protocolVersion}:fs=${params.clientCapabilities?.fs?.readTextFile}/${params.clientCapabilities?.fs?.writeTextFile}:terminal=${params.clientCapabilities?.terminal}:client=${params.clientInfo?.name}`,
    );
    if (mode === 'silent') return;
    return reply({
      protocolVersion: mode === 'version2' ? 2 : 1,
      agentCapabilities: {
        loadSession: mode !== 'noload',
        ...(mode === 'models-resume-drift' ? { sessionCapabilities: { resume: {} } } : {}),
        promptCapabilities: { image: mode === 'images', audio: false, embeddedContext: true },
      },
      authMethods: [{ id: 'fixture-login', name: 'Fixture login' }],
      agentInfo: { name: 'oaa-acp-fixture', version: '1.0.0' },
    });
  }
  if (method === 'session/new') {
    log(`session/new:${params.cwd}:mcp=${params.mcpServers?.length}`);
    if (mode === 'auth') return error(-32000, 'Authentication required');
    const sessionId = `fixture-session-${process.pid}-${Date.now()}`;
    const state = load();
    state.sessions[sessionId] = [];
    save(state);
    // Pre-prompt chatter that must not become task output.
    update(sessionId, { sessionUpdate: 'available_commands_update', availableCommands: [] });
    say(sessionId, 'NOT-PART-OF-THE-TURN');
    return reply({ sessionId, ...(modelFixture ? { configOptions: [modelOption()] } : {}) });
  }
  if (method === 'session/resume' && mode === 'models-resume-drift') {
    log(`session/resume:${params.sessionId}`);
    if (!load().sessions[params.sessionId]) return error(-32002, 'Session not found');
    return reply({ configOptions: [modelOption()] });
  }
  if (method === 'session/load') {
    const history = load().sessions[params.sessionId];
    log(`session/load:${params.sessionId}:${params.cwd}`);
    if (!history) return error(-32002, 'Session not found');
    // Replayed history arrives before the response and must not be duplicated into new output.
    for (const turn of history) {
      say(params.sessionId, turn.user, 'user_message_chunk');
      say(params.sessionId, turn.agent);
    }
    return reply({});
  }
  if (method === 'session/set_config_option') {
    if (params.configId !== 'model' || !['fixture-small', 'fixture-large'].includes(params.value))
      return error(-32602, 'Unknown configuration value');
    if (mode === 'models-restore-reject') return error(-32602, 'Restore setter refused');
    if (mode === 'models-restore-wrong-category')
      return reply({
        configOptions: [{ ...modelOption(), category: 'mode', currentValue: params.value }],
      });
    model = params.value;
    log(`model:${model}`);
    return reply({ configOptions: [modelOption()] });
  }
  if (method === 'session/prompt') return prompt(id, params);
  if (method === 'session/cancel') {
    log(`cancel:${params.sessionId}`);
    prompts.get(params.sessionId)?.();
    return;
  }
  if (id !== undefined) error(-32601, `Method not found: ${method}`);
}

async function prompt(id, params) {
  const sessionId = params.sessionId;
  const input = params.prompt.map((block) => (block.type === 'text' ? block.text : '')).join('');
  log(`prompt:${input.split('\n')[0]}`);
  const reply = (result) => send({ id, result });
  // A `MODE:<name>` marker in the prompt overrides the process mode for this turn, so one
  // configured adapter can exercise every behaviour (used by the conformance matrix).
  const requested = /MODE:([a-z-]+)/.exec(input)?.[1];
  const turnMode =
    requested === 'approval'
      ? 'permission'
      : requested && requested !== 'artifact'
        ? requested
        : mode;
  if (requested === 'artifact') {
    mkdirSync('outputs', { recursive: true });
    writeFileSync(path.join('outputs', 'acp.txt'), 'artifact');
  }
  if (turnMode === 'fail')
    return send({
      id,
      error: { code: -32603, message: 'fixture failure token=fixture-secret-value-123456' },
    });
  if (turnMode === 'crash') {
    process.stderr.write('fixture crashed on purpose\n');
    process.exit(3);
  }
  if (turnMode === 'refusal') {
    say(sessionId, 'I refuse.');
    return reply({ stopReason: 'refusal' });
  }
  if (turnMode === 'after-prompt' || turnMode === 'prompt-with-pending-permission') {
    log(`subagents-advertised:${subagentsAdvertised}`);
    const batch = [];
    const enqueue = (packet) => batch.push(packet);
    const askToWrite = (target) =>
      ask(
        'session/request_permission',
        {
          sessionId: target,
          toolCall: { toolCallId: 'call-1', title: 'Fixture permission', kind: 'edit' },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        },
        enqueue,
      );
    const notice = (target, sessionUpdate, data) =>
      enqueue({
        method: 'session/update',
        params: { sessionId: target, update: { sessionUpdate, ...data } },
      });
    enqueue({ id: id + 5000, result: { stopReason: 'end_turn' } });
    notice(sessionId, 'agent_message_chunk', {
      content: { type: 'text', text: 'before-response' },
    });
    notice(sessionId, 'usage_update', { used: 5, size: 500 });
    const early = turnMode === 'prompt-with-pending-permission' ? askToWrite(sessionId) : undefined;
    const end = { id, result: { stopReason: 'end_turn' } };
    if (early) {
      const gate = process.argv[3];
      if (!gate) enqueue(end);
      process.stdout.write(batch.map(frame).join(''));
      if (gate) {
        while (!existsSync(gate)) await new Promise((resolve) => setTimeout(resolve, 10));
        send(end);
      }
      await early;
      return;
    }
    enqueue(end);
    notice(sessionId, 'agent_message_chunk', { content: { type: 'text', text: 'after-response' } });
    notice(sessionId, 'usage_update', { used: 490, size: 500 });
    const late = [askToWrite(sessionId), askToWrite(`${sessionId}-child`)];
    notice(`${sessionId}-child`, 'tool_call_update', {
      toolCallId: 'call-1',
      title: 'Foreign detail',
    });
    // Force the response and its trailing frames onto the same pipe write.
    process.stdout.write(batch.map(frame).join(''));
    const outcomes = await Promise.all(late);
    log(`terminal-permissions:${outcomes.map((r) => r.result?.outcome?.outcome).join(',')}`);
    return;
  }
  if (turnMode === 'hang' || turnMode === 'hang-usage' || turnMode === 'stubborn') {
    update(sessionId, { sessionUpdate: 'usage_update', used: 1234, size: 200000 });
    say(sessionId, 'working...');
    if (turnMode === 'stubborn') return;
    await new Promise((resolve) => prompts.set(sessionId, resolve));
    log('cancel-acknowledged');
    return reply({
      stopReason: 'cancelled',
      ...(turnMode === 'hang-usage'
        ? { usage: { inputTokens: 11, outputTokens: 7, totalTokens: 18 } }
        : {}),
    });
  }
  if (
    [
      'permission',
      'permission-always',
      'permission-choices',
      'permission-duplicate',
      'permission-evidence',
      'permission-changed',
      'permission-hidden',
      'permission-too-large',
      'permission-missing',
      'permission-inflight-duplicate',
      'permission-foreign-session',
      'permission-foreign-update',
    ].includes(turnMode)
  ) {
    const toolCall = {
      toolCallId: 'call-1',
      title:
        turnMode === 'permission-choices'
          ? 'Choose the output destination'
          : 'Write outputs/approved.txt',
      kind: turnMode === 'permission-choices' ? 'other' : 'edit',
      rawInput: { path: 'outputs/approved.txt', content: 'approved' },
      locations: [{ path: 'outputs/approved.txt' }],
    };
    if (turnMode === 'permission-evidence') {
      const longPath = `fixture/${'a'.repeat(1100)}/tail.txt`;
      toolCall.locations = [
        ...Array.from({ length: 21 }, (_, i) => ({ path: `fixture/${i}.txt` })),
        { path: longPath, line: 7 },
      ];
      toolCall.rawInput.path = longPath;
      toolCall.name = 'fixture_write';
      toolCall.content = [{ type: 'diff', path: longPath, oldText: '', newText: 'fixture' }];
    }
    if (turnMode === 'permission-hidden') toolCall.locations.push({ path: null });
    if (turnMode === 'permission-too-large') toolCall.rawInput.content = '\u4e2d'.repeat(3000);
    if (turnMode !== 'permission-missing')
      update(sessionId, { sessionUpdate: 'tool_call', ...toolCall, status: 'pending' });
    const options =
      turnMode === 'permission-always'
        ? [
            { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
            { optionId: 'no', name: 'Reject', kind: 'reject_once' },
          ]
        : [
            { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
            {
              optionId: 'once',
              name: turnMode === 'permission-choices' ? 'First destination' : 'Allow',
              kind: 'allow_once',
            },
            ...(turnMode === 'permission-choices'
              ? [{ optionId: 'second', name: 'Second destination', kind: 'allow_once' }]
              : turnMode === 'permission-duplicate'
                ? [{ optionId: 'no', name: 'Another permission', kind: 'allow_once' }]
                : []),
            { optionId: 'no', name: 'Reject', kind: 'reject_once' },
          ];
    const pending = ask('session/request_permission', {
      sessionId,
      toolCall:
        turnMode === 'permission-evidence' || turnMode === 'permission-missing'
          ? { toolCallId: toolCall.toolCallId }
          : toolCall,
      options,
    });
    if (turnMode === 'permission-foreign-session') {
      const foreign = await ask('session/request_permission', {
        sessionId: `${sessionId}-child`,
        toolCall: { ...toolCall, title: 'Foreign detail' },
        options,
      });
      log(`foreign-permission:${foreign.result?.outcome?.outcome}`);
    }
    if (turnMode === 'permission-foreign-update')
      update(`${sessionId}-child`, {
        sessionUpdate: 'tool_call_update',
        toolCallId: toolCall.toolCallId,
        title: 'Foreign detail',
      });
    if (turnMode === 'permission-changed')
      update(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: toolCall.toolCallId,
        status: 'in_progress',
        locations: [{ path: 'fixture/changed.txt' }],
      });
    if (turnMode === 'permission-inflight-duplicate') {
      const repeated = await ask('session/request_permission', { sessionId, toolCall, options });
      log(`duplicate-permission:${repeated.result?.outcome?.outcome}`);
    }
    const answer = await pending;
    const outcome = answer.result?.outcome;
    log(`permission:${outcome?.outcome}:${outcome?.optionId ?? ''}`);
    if (outcome?.outcome === 'selected' && outcome.optionId === 'once') {
      mkdirSync('outputs', { recursive: true });
      writeFileSync(path.join('outputs', 'approved.txt'), 'approved');
      update(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-1',
        status: 'completed',
      });
      say(sessionId, 'Permission granted; file written.');
    } else {
      update(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-1',
        status: 'failed',
      });
      say(sessionId, 'Permission refused; nothing written.');
    }
    return reply({ stopReason: 'end_turn' });
  }
  const state = load();
  const history = state.sessions[sessionId] ?? [];
  update(sessionId, {
    sessionUpdate: 'agent_thought_chunk',
    content: { type: 'text', text: 'PRIVATE-THOUGHT' },
  });
  update(sessionId, {
    sessionUpdate: 'tool_call',
    toolCallId: 'read-1',
    title: 'Read input',
    kind: 'read',
    status: 'in_progress',
  });
  update(sessionId, {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'read-1',
    status: 'completed',
  });
  update(sessionId, {
    sessionUpdate: 'plan',
    entries: [{ content: 'Answer', priority: 'high', status: 'completed' }],
  });
  // Image inputs (docs/images.md): report image blocks and which named workspace files exist.
  const imageBlocks = params.prompt.filter((block) => block.type === 'image');
  for (const block of imageBlocks) log(`image:${block.mimeType}:${block.data?.length ?? 0}`);
  if (input.includes('ECHO-IMAGES')) {
    const named = [...input.matchAll(/(inputs\/\S+)/g)].map((m) => m[1]);
    const present = named.filter((file) => existsSync(file));
    say(sessionId, `images=${imageBlocks.length};files=${present.length}/${named.length}`);
    return reply({ stopReason: 'end_turn' });
  }
  const marker = /MARKER:(\S+)/.exec(input)?.[1] ?? 'none';
  const parts = [
    `ACP fixture turn ${history.length + 1}`,
    ` (model ${modelFixture ? model : 'default'})`,
    `: ${marker}`,
  ];
  for (const part of parts) say(sessionId, part);
  update(sessionId, { sessionUpdate: 'usage_update', used: 1234, size: 200000 });
  history.push({ user: input, agent: parts.join('') });
  state.sessions[sessionId] = history;
  save(state);
  return reply({
    stopReason: 'end_turn',
    ...(turnMode === 'zero-usage'
      ? { usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } }
      : mode === 'stream'
        ? { usage: { inputTokens: 11, outputTokens: 7, totalTokens: 18 } }
        : {}),
  });
}
