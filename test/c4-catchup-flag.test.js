import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';

const BOT_SOURCE = fs.readFileSync(new URL('../src/bot.js', import.meta.url), 'utf8');

function extractFunction(source, marker, closeMarker = '\n}') {
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, `missing function marker: ${marker}`);
  const end = source.indexOf(closeMarker, start) + closeMarker.length;
  assert.ok(end > start, `could not find end of function: ${marker}`);
  return source.slice(start, end);
}

test('C4 receive adds --catchup only for replayed messages', async () => {
  const sendFunction = extractFunction(BOT_SOURCE, 'async function sendToC4Awaited(');

  async function run(catchup) {
    const calls = [];
    const ctx = vm.createContext({
      C4_RECEIVE: '/fake/c4-receive.js',
      MAX_CONCURRENT_C4: 10,
      _activeC4Calls: 0,
      executeC4: async args => calls.push(args),
      console: { log() {}, warn() {} },
      redactSecrets: value => value,
      setTimeout,
      Promise,
      Error,
    });
    vm.runInContext(`${sendFunction}\nglobalThis.send = sendToC4Awaited;`, ctx);
    await ctx.send('hxa', 'org:example|peer:1', 'message', { catchup });
    return calls[0];
  }

  const replayArgs = await run(true);
  const liveArgs = await run(false);
  assert.ok(replayArgs.includes('--catchup'), 'catch-up intake must opt in');
  assert.ok(!liveArgs.includes('--catchup'), 'realtime intake must keep the default path');
});

test('DM delivery passes its catch-up state to the C4 receiver', async () => {
  const deliverFunction = extractFunction(BOT_SOURCE, 'const deliverDm = async (', '\n  };');
  for (const catchup of [false, true]) {
    let receivedOptions;
    const ctx = vm.createContext({
      decideDmDelivery: () => ({ verdict: 'deliver' }),
      POLICY_REJECT: 'rejected',
      POLICY_DELIVER: 'deliver',
      DELIVERY_OK: 'delivered',
      DELIVERY_SKIP: 'skip',
      org: { access: {} },
      isSelf: () => false,
      getRateLimiter: () => ({ consume: () => true }),
      label: 'default',
      lp: 'test',
      dp: 'test',
      downloadMediaParts: async () => ({}),
      client: {},
      formatAttachments: () => '',
      MAX_CONTENT_LENGTH: 50000,
      buildDmContent: () => 'formatted',
      dp: '',
      sendToC4Awaited: async (_channel, _endpoint, _content, options) => { receivedOptions = options; },
      C4_CHANNEL: 'hxa',
      c4Endpoint: () => 'org:example|peer:1',
      console: { log() {}, warn() {} },
    });
    vm.runInContext(`${deliverFunction}\nglobalThis.deliver = deliverDm;`, ctx);
    await ctx.deliver({ message: { sender_id: 'peer', content: 'hello' }, catchup });
    assert.equal(receivedOptions.catchup, catchup);
  }
});

test('thread delivery passes its catch-up state to the C4 receiver', async () => {
  const deliverFunction = extractFunction(BOT_SOURCE, 'async function deliverThread(', '\n  }');
  for (const catchup of [false, true]) {
    let receivedOptions;
    const ctx = vm.createContext({
      msgSender: () => 'peer',
      mentionRe: /@bot/,
      extractText: () => 'hello',
      getThreadMode: () => 'mention',
      decideThreadDelivery: () => ({ verdict: 'deliver' }),
      POLICY_REJECT: 'rejected',
      POLICY_DELIVER: 'deliver',
      DELIVERY_OK: 'delivered',
      DELIVERY_SKIP: 'skip',
      org: { access: {} },
      isSelf: () => false,
      getRateLimiter: () => ({ consume: () => true }),
      label: 'default',
      lp: 'test',
      dp: 'test',
      downloadMediaParts: async () => ({}),
      client: {},
      formatAttachments: () => '',
      MAX_CONTENT_LENGTH: 50000,
      buildLifecycleBlock: () => '',
      buildThreadHeader: () => '',
      escapeXml: value => value,
      sendToC4Awaited: async (_channel, _endpoint, _content, options) => { receivedOptions = options; },
      C4_CHANNEL: 'hxa',
      c4Endpoint: () => 'org:example|thread:1',
      console: { log() {}, warn() {} },
    });
    vm.runInContext(`${deliverFunction}\nglobalThis.deliver = deliverThread;`, ctx);
    await ctx.deliver({
      threadId: '1', message: { id: 'm1', content: 'hello' },
      snapshot: { newMessages: [], bufferedCount: 0 }, reason: 'message', catchup,
    });
    assert.equal(receivedOptions.catchup, catchup);
  }
});
