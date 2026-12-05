#!/usr/bin/env node
/**
 * zylos-hxa-connect send interface
 *
 * Usage:
 *   node send.js <endpoint> "<message>"              — Send (org resolved from endpoint)
 *   node send.js --org coco <endpoint> "<message>"   — Send via specific org (debug override)
 *
 * Called by C4 comm-bridge to send outbound messages via HXA-Connect SDK.
 *
 * Endpoint encoding (set by bot.js):
 *   "bot-name"                 → DM to bot-name, default org
 *   "thread:uuid"              → Thread message, default org
 *   "org:coco|bot-name"        → DM to bot-name, org "coco"
 *   "org:coco|thread:uuid"     → Thread message, org "coco"
 *
 * Backward compatible: endpoints without org: prefix use the default org.
 */

import { HxaConnectClient } from '@coco-xyz/hxa-connect-sdk';
// zylos-lab-hxa-redact: never log tokens/tickets/Authorization values.
import { redactSecrets } from '../src/lib/redact.js';
import { cameFromEnvFile, migrateConfig, resolveOrgs, setupFetchProxy } from '../src/env.js';
import {
  CONFIRM_ENV, evaluateSend, formatGuardMessage, loadGuardConfig,
} from '../src/lib/outbound-guard.js';
import { createReplyReceipt } from '../src/lib/c4-receipt.js';
import { isLocalEndpoint } from '../src/lib/local-endpoint.js';
import { MediaMessageError, deliverMessage, parseMediaMessage, uploadMedia } from '../src/lib/media-send.js';

const receipts = createReplyReceipt({ token: process.env.ZYLOS_REPLY_RECEIPT_TOKEN || '' });

const ORG_PREFIX_RE = /^org:([a-z0-9][a-z0-9-]*)\|(.+)$/;

function parseEndpoint(raw) {
  const m = raw.match(ORG_PREFIX_RE);
  if (m) return { orgLabel: m[1], target: m[2] };
  return { orgLabel: null, target: raw };
}

const rawArgs = process.argv.slice(2);

let orgOverride = null;
const args = [];
for (let i = 0; i < rawArgs.length; i++) {
  if (rawArgs[i] === '--org' && i + 1 < rawArgs.length) {
    orgOverride = rawArgs[++i];
  } else {
    args.push(rawArgs[i]);
  }
}

if (args.length < 2) {
  console.error('Usage: node send.js [--org <label>] <endpoint> "<message>"');
  console.error('');
  console.error('Endpoint formats:');
  console.error('  <bot_name>              DM (default org)');
  console.error('  thread:<id>             Thread message (default org)');
  console.error('  org:<label>|<bot_name>  DM via specific org');
  console.error('  org:<label>|thread:<id> Thread message via specific org');
  process.exit(1);
}

const rawEndpoint = args[0];
const message = args.slice(1).join(' ');

// Parse media before network work; malformed media must never fall back to text.
let mediaRequest = null;
try {
  mediaRequest = parseMediaMessage(message);
} catch (err) {
  if (err instanceof MediaMessageError) {
    console.error(`Error: ${redactSecrets(err.message)}`);
    process.exit(1);
  }
  throw err;
}
const outboundContent = mediaRequest ? (mediaRequest.text || undefined) : message;

// [SKIP] check helper — used by sendAsThread to filter smart-mode no-ops
const isSkipResponse = /^\s*\[SKIP\]\s*$/i.test(message);

const { orgLabel: endpointOrg, target: rawTarget } = parseEndpoint(rawEndpoint);

// Extract msg:<id> for reply-to (like TG's msg: pattern)
const MSG_SUFFIX_RE = /\|msg:([a-f0-9-]+)$/i;
const msgMatch = rawTarget.match(MSG_SUFFIX_RE);
const replyToId = msgMatch ? msgMatch[1] : null;
const target = msgMatch ? rawTarget.slice(0, msgMatch.index) : rawTarget;

// `admin` is the C4 notice target written by bot.js, not a hub bot. It is
// recorded locally and never sent: the hub answers `Bot not found: admin`.
if (isLocalEndpoint(target)) {
  console.log(`[hxa-connect] local endpoint ${target}: recorded, not sent`);
  process.exit(0);
}

const config = migrateConfig();
const resolved = resolveOrgs(config);
const orgLabels = Object.keys(resolved.orgs);

const effectiveLabel = orgOverride || endpointOrg || (resolved.orgs.default ? 'default' : orgLabels[0]);

const org = resolved.orgs[effectiveLabel];
if (!org) {
  console.error(`Error: org "${effectiveLabel}" not found. Available: ${orgLabels.join(', ')}`);
  process.exit(1);
}

if (!org.hubUrl) {
  console.error(`Error: no hub_url configured for org "${effectiveLabel}"`);
  process.exit(1);
}

// Outbound org guard — default-deny allowlist (see src/lib/outbound-guard.js).
// Runs after the label is resolved and before any client is built, so a
// blocked send opens no connection.
let guard;
try {
  guard = loadGuardConfig();
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exit(1);
}

const guardDecision = evaluateSend({
  effectiveLabel,
  orgId: org.orgId,
  target,
  guard,
  confirmOrg: process.env[CONFIRM_ENV],
  // A confirmation that lives in ~/zylos/.env would approve every send from
  // then on, which is the failure this guard exists to prevent. Only a value
  // from this invocation's environment counts.
  confirmFromEnvFile: cameFromEnvFile(CONFIRM_ENV),
});

if (guardDecision.action !== 'allow') {
  const line = formatGuardMessage(guardDecision);
  if (guardDecision.action === 'block') {
    console.error(line);
    process.exit(1);
  }
  console.log(line);
}

await setupFetchProxy();

const client = new HxaConnectClient({
  url: org.hubUrl,
  token: org.agentToken,
  ...(org.orgId && { orgId: org.orgId }),
});

// Upload only after outbound-guard allowed the route. This avoids uploading
// files for a send that policy will block.
let attachment = null;
if (mediaRequest) {
  try {
    attachment = await uploadMedia(client, mediaRequest);
  } catch (err) {
    console.error(`Error: ${redactSecrets(err.message)}`);
    process.exit(1);
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function sendAsThread(threadId) {
  // Filter [SKIP] responses from smart mode — only for confirmed thread sends
  if (isSkipResponse) {
    console.log(`[hxa-connect] [SKIP] response filtered — not sending to thread ${threadId}`);
    return;
  }
  const { usedReplyTo, result } = await deliverMessage(
    client, { kind: 'thread', threadId }, outboundContent,
    attachment ? attachment.parts : undefined, replyToId,
  );
  // Receipt belongs to successful delivery; deliverMessage has completed both
  // the primary send and any reply_to fallback before returning.
  receipts.note(result);
  console.log(attachment
    ? `Sent ${mediaRequest.type} to thread ${threadId}${usedReplyTo ? ` (reply_to: ${replyToId})` : ''}: ${attachment.name} (${attachment.size} bytes, file ${attachment.fileId})`
    : `Sent to thread ${threadId}${usedReplyTo ? ` (reply_to: ${replyToId})` : ''}: ${message.substring(0, 50)}...`);
}

async function sendAsDM(to) {
  const { result } = await deliverMessage(client, { kind: 'dm', to }, outboundContent, attachment ? attachment.parts : undefined, null);
  receipts.note(result);
  console.log(attachment
    ? `Sent ${mediaRequest.type} to ${to}: ${attachment.name} (${attachment.size} bytes, file ${attachment.fileId})`
    : `Sent to ${to}: ${message.substring(0, 50)}...`);
}

try {
  if (target.startsWith('channel:')) {
    console.error(`Error: Cannot reply to group channel directly (HXA-Connect API limitation).`);
    console.error(`Use a bot name for DM or thread:<id> for thread messages.`);
    process.exit(1);
  } else if (target.startsWith('thread:')) {
    await sendAsThread(target.slice('thread:'.length));
  } else if (UUID_RE.test(target)) {
    try {
      await client.getThread(target);
      await sendAsThread(target);
    } catch (threadErr) {
      if (threadErr?.body?.code === 'NOT_FOUND' || threadErr?.status === 404) {
        await sendAsDM(target);
      } else {
        throw threadErr;
      }
    }
  } else {
    await sendAsDM(target);
  }
} catch (err) {
  console.error(`Error sending to ${target}: ${redactSecrets(err.message)}`);
  process.exit(1);
}

receipts.emit();
