const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'settlemint-sec-test-'));
process.env.SPLITWISE_DB_PATH = path.join(tmpDir, 'sec-test.db');

const { db } = require('../src/db');
const { HybridLogicalClock } = require('../src/hlc');
const expenses = require('../src/expenses');
const { Sync } = require('../src/sync');
const messageCrypto = require('../src/messageCrypto');

const SB_URL = 'https://exampleproj.supabase.co';
const SB_KEY = 'sb_publishable_test_key_123456789';

test.after(() => {
  try {
    db.close();
  } catch (_) {}
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch (_) {}
});

test('MessageCrypto encrypts/decrypts with AES-256-GCM and normalizes URLs consistently', () => {
  const ct = messageCrypto.encryptText(
    'https://EXAMPLEPROJ.supabase.co/rest/v1/',
    SB_KEY,
    'dm_alice_bob',
    'msg-1',
    'alice',
    'Hey Nisha, Rs 450 sent!'
  );
  assert.equal(ct.startsWith('e2ee:v1:'), true);
  assert.equal(ct.includes('Rs 450'), false);

  const plain = messageCrypto.decryptText(SB_URL, `  ${SB_KEY} `, 'dm_alice_bob', 'msg-1', 'alice', ct);
  assert.equal(plain, 'Hey Nisha, Rs 450 sent!');
});

test('MessageCrypto uses unique random IV per message and is idempotent on ciphertext', () => {
  const ct1 = messageCrypto.encryptText(SB_URL, SB_KEY, 'grp1', 'm1', 'dev1', 'hello');
  const ct2 = messageCrypto.encryptText(SB_URL, SB_KEY, 'grp1', 'm1', 'dev1', 'hello');
  assert.notEqual(ct1, ct2);
  assert.equal(messageCrypto.encryptText(SB_URL, SB_KEY, 'grp1', 'm1', 'dev1', ct1), ct1);
});

test('MessageCrypto binds AAD to conversation, msgId, sender and detects tampering/wrong keys', () => {
  const ct = messageCrypto.encryptText(SB_URL, SB_KEY, 'dm_alice_bob', 'm1', 'alice', 'Secret note');

  // Conversation transplant attempt fails
  assert.equal(messageCrypto.decryptText(SB_URL, SB_KEY, 'dm_alice_eve', 'm1', 'alice', ct), '[Encrypted message]');
  // Message ID replay/swap fails
  assert.equal(messageCrypto.decryptText(SB_URL, SB_KEY, 'dm_alice_bob', 'm2', 'alice', ct), '[Encrypted message]');
  // Sender spoofing fails
  assert.equal(messageCrypto.decryptText(SB_URL, SB_KEY, 'dm_alice_bob', 'm1', 'eve', ct), '[Encrypted message]');
  // Wrong anonKey fails
  assert.equal(messageCrypto.decryptText(SB_URL, 'wrong-key', 'dm_alice_bob', 'm1', 'alice', ct), '[Encrypted message]');

  // Ciphertext bit flip fails GCM authentication tag
  const parts = ct.split(':');
  const flipped = Buffer.from(parts[3], 'base64');
  flipped[0] ^= 0xff;
  const tampered = `${parts[0]}:${parts[1]}:${parts[2]}:${flipped.toString('base64')}`;
  assert.equal(messageCrypto.decryptText(SB_URL, SB_KEY, 'dm_alice_bob', 'm1', 'alice', tampered), '[Encrypted message]');

  // Legacy plaintext remains readable
  assert.equal(messageCrypto.decryptText(SB_URL, SB_KEY, 'grp1', 'm0', 'alice', 'legacy plaintext'), 'legacy plaintext');
});

test('Expense description encryption clones payload without mutating local object', () => {
  const localExp = {
    id: 'exp-99',
    group_id: 'grp-flat',
    description: 'Wifi Bill March',
    amount: 1200,
    created_by_device: 'chandan1',
  };
  const encrypted = messageCrypto.encryptExpenseForCloud(localExp, 'grp-flat', SB_URL, SB_KEY);
  assert.equal(localExp.description, 'Wifi Bill March');
  assert.equal(encrypted.description.startsWith('e2ee:v1:'), true);
  assert.equal(encrypted.description.includes('Wifi'), false);

  const decrypted = messageCrypto.decryptExpenseFromCloud(encrypted, 'grp-flat', SB_URL, SB_KEY);
  assert.equal(decrypted.description, 'Wifi Bill March');
});

test('DM participant isolation rejects third parties and prefix collisions', () => {
  assert.equal(messageCrypto.isDirectConversationParticipant('dm_chandan_nisha', 'chandan'), true);
  assert.equal(messageCrypto.isDirectConversationParticipant('dm_chandan_nisha', 'nisha'), true);
  assert.equal(messageCrypto.isDirectConversationParticipant('dm_chandan_nisha', 'shobhit'), false);
  assert.equal(messageCrypto.isDirectConversationParticipant('dm_chandan_nisha', 'cha'), false);
  assert.equal(messageCrypto.isDirectConversationParticipant('dm_chandan_', 'chandan'), false);
  assert.equal(messageCrypto.isDirectConversationParticipant('grp_1234', 'chandan'), false);
});

test('WebSocket LAN Sync enforces shared group authorization on SYNC_REQUEST and SYNC_DATA', () => {
  const clock = new HybridLogicalClock('dev_owner');
  const sharedGrp = expenses.createGroup('Shared Flat', 'dev_owner', 'Owner');
  const secretGrp = expenses.createGroup('Private Family', 'dev_owner', 'Owner');
  const ownerMember = expenses.listMembers(secretGrp.id)[0];
  expenses.addExpense(clock, {
    groupId: secretGrp.id,
    description: 'Secret Flight',
    amount: 15000,
    paidBy: ownerMember.id,
    splitBetween: [ownerMember.id],
    category: 'Travel',
    date: '2026-12-01',
    deviceId: 'dev_owner',
  });

  const sync = new Sync({ deviceId: 'dev_owner', deviceName: 'Owner', port: 0, hlcClock: clock });
  const sentPayloads = [];
  const fakeWs = {
    readyState: 1,
    send: (raw) => sentPayloads.push(JSON.parse(raw)),
  };

  // Remote peer announces ONLY sharedGrp
  sync._onHello(fakeWs, { deviceId: 'dev_peer', groups: [sharedGrp.id] });
  assert.equal(fakeWs._authorizedGroupIds.has(sharedGrp.id), true);
  assert.equal(fakeWs._authorizedGroupIds.has(secretGrp.id), false);

  // Remote peer maliciously requests secretGrp anyway
  sentPayloads.length = 0;
  sync._onSyncRequest(fakeWs, {
    deviceId: 'dev_peer',
    groups: [secretGrp.id, sharedGrp.id],
    checkpoints: {},
  });
  const response = sentPayloads.find((p) => p.type === 'SYNC_DATA');
  assert.ok(response);
  assert.equal(Boolean(response.groups[secretGrp.id]), false);
  assert.equal(Boolean(response.groups[sharedGrp.id]), true);

  // Remote peer maliciously pushes unsolicited expense into secretGrp
  sync._onSyncData(fakeWs, {
    deviceId: 'dev_peer',
    groups: {
      [secretGrp.id]: {
        members: [],
        expenses: [{
          id: 'exp-injected',
          description: 'Fake Debt',
          amount: 99999,
          paid_by: 'dev_peer',
          split_between: ['dev_owner'],
          created_by_device: 'dev_peer',
          hlc: clock.tick(),
          deleted: false,
          updated_hlc: clock.tick(),
        }],
      },
    },
  });
  const secretExpenses = expenses.listExpenses(secretGrp.id);
  assert.equal(secretExpenses.some((e) => e.id === 'exp-injected'), false);
});

test('mergeExpensesBatch & mergeMessagesBatch heal encrypted rows and protect plaintext', () => {
  const clock = new HybridLogicalClock('dev_heal');
  const grp = expenses.createGroup('Heal Group', 'dev_heal', 'Tester');
  const mem = expenses.listMembers(grp.id)[0];
  const sameHlc = clock.tick();

  // 1. Stale ciphertext stored locally gets healed by same-HLC plaintext sync
  expenses.mergeExpensesBatch(grp.id, [{
    id: 'exp-heal-1',
    description: 'e2ee:v1:abc:defg1234567890123456',
    amount: 330,
    paid_by: mem.id,
    split_between: [mem.id],
    category: 'Groceries',
    date: '2026-12-05',
    created_by_device: 'dev_heal',
    hlc: sameHlc,
    deleted: false,
    updated_hlc: sameHlc,
  }], clock);

  expenses.mergeExpensesBatch(grp.id, [{
    id: 'exp-heal-1',
    description: 'Fresh Vegetables',
    amount: 330,
    paid_by: mem.id,
    split_between: [mem.id],
    category: 'Groceries',
    date: '2026-12-05',
    created_by_device: 'dev_heal',
    hlc: sameHlc,
    deleted: false,
    updated_hlc: sameHlc,
  }], clock);

  let row = expenses.listExpenses(grp.id).find((e) => e.id === 'exp-heal-1');
  assert.equal(row.description, 'Fresh Vegetables');

  // 2. Newer placeholder cannot overwrite existing valid plaintext
  const newerHlc = clock.tick();
  expenses.mergeExpensesBatch(grp.id, [{
    id: 'exp-heal-1',
    description: '[Encrypted message]',
    amount: 330,
    paid_by: mem.id,
    split_between: [mem.id],
    category: 'Groceries',
    date: '2026-12-05',
    created_by_device: 'dev_heal',
    hlc: sameHlc,
    deleted: false,
    updated_hlc: newerHlc,
  }], clock);

  row = expenses.listExpenses(grp.id).find((e) => e.id === 'exp-heal-1');
  assert.equal(row.description, 'Fresh Vegetables');

  // 3. Encrypted message gets healed cleanly by plaintext sync with same ID
  const msgHlc = clock.tick();
  expenses.mergeMessagesBatch(grp.id, [{
    id: 'msg-heal-1',
    sender_device_id: 'dev_heal',
    sender_name: 'Tester',
    text: 'e2ee:v1:iv:ct',
    timestamp: '2026-12-05T08:00:00.000Z',
    hlc: msgHlc,
  }], clock);
  expenses.mergeMessagesBatch(grp.id, [{
    id: 'msg-heal-1',
    sender_device_id: 'dev_heal',
    sender_name: 'Tester',
    text: 'Hello everyone!',
    timestamp: '2026-12-05T08:00:00.000Z',
    hlc: msgHlc,
  }], clock);

  const msgs = expenses.listMessages(grp.id);
  assert.equal(msgs.find((m) => m.id === 'msg-heal-1').text, 'Hello everyone!');
});
