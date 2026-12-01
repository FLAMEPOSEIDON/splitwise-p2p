const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'settlemint-test-'));
const dbFile = path.join(tmpDir, 'test.db');
process.env.SPLITWISE_DB_PATH = dbFile;

const { db } = require('../src/db');
const { HybridLogicalClock, compareHLC } = require('../src/hlc');
const expenses = require('../src/expenses');

test.after(() => {
  try {
    db.close();
  } catch (_) {}
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch (_) {}
});

test('HLC ticks monotonically and folds remote clocks ahead', () => {
  const clockA = new HybridLogicalClock('devA');
  const t1 = clockA.tick();
  const t2 = clockA.tick();
  assert.equal(compareHLC(t2, t1) > 0, true);

  const futureRemote = `${String(Date.now() + 60000).padStart(15, '0')}-0005-devB`;
  const merged = clockA.update(futureRemote);
  assert.equal(compareHLC(merged, futureRemote) > 0, true);
});

test('Group balances, multi-payer, custom split, and debt simplification work accurately', () => {
  const clock = new HybridLogicalClock('dev_alice');
  const group = expenses.createGroup('Goa Trip', 'dev_alice', 'Alice', [
    { name: 'Bob', deviceId: 'dev_bob' },
    { name: 'Cara', deviceId: 'dev_cara' },
  ]);

  const members = expenses.listMembers(group.id);
  assert.equal(members.length, 3);
  const byName = Object.fromEntries(members.map((m) => [m.name, m.id]));

  // Expense 1: Alice pays ₹900 equally among all 3 (Alice +600, Bob -300, Cara -300)
  expenses.addExpense(clock, {
    groupId: group.id,
    description: 'Dinner',
    amount: 900,
    paidBy: byName.Alice,
    splitBetween: [byName.Alice, byName.Bob, byName.Cara],
    category: 'Dining out',
    date: '2026-11-20',
    deviceId: 'dev_alice',
  });

  // Expense 2: Multi-payer (Bob 200 + Cara 400 = 600), Custom shares (Alice 300, Bob 150, Cara 150)
  // Cumulative: Alice +300, Bob -250, Cara -50
  expenses.addExpense(clock, {
    groupId: group.id,
    description: 'Cab & Snacks',
    amount: 600,
    paidBy: JSON.stringify([
      { memberId: byName.Bob, amount: 200 },
      { memberId: byName.Cara, amount: 400 },
    ]),
    splitBetween: [
      { memberId: byName.Alice, share: 300 },
      { memberId: byName.Bob, share: 150 },
      { memberId: byName.Cara, share: 150 },
    ],
    category: 'Transportation',
    date: '2026-11-21',
    deviceId: 'dev_alice',
  });

  const balances = expenses.computeBalances(group.id);
  assert.equal(Math.round(balances[byName.Alice]), 300);
  assert.equal(Math.round(balances[byName.Bob]), -250);
  assert.equal(Math.round(balances[byName.Cara]), -50);

  const settlements = expenses.simplifyDebts(group.id);
  assert.equal(settlements.length, 2);
  const totalSettled = settlements.reduce((sum, s) => sum + s.amount, 0);
  assert.equal(Math.round(totalSettled), 300);
  assert.ok(settlements.every((s) => s.to === byName.Alice));
});

test('Archive/unarchive toggles group archived state in listGroups', () => {
  const group = expenses.createGroup('Old Apartment', 'dev_alice', 'Alice');
  expenses.setGroupArchived(group.id, true);
  let found = expenses.listGroups().find((g) => g.id === group.id);
  assert.equal(found.archived, true);

  expenses.setGroupArchived(group.id, false);
  found = expenses.listGroups().find((g) => g.id === group.id);
  assert.equal(found.archived, false);
});

test('Disappearing chat retention purges expired messages locally and guards merge', () => {
  const clock = new HybridLogicalClock('dev_alice');
  const group = expenses.createGroup('Ephemeral Chat', 'dev_alice', 'Alice');

  const twoHoursAgo = new Date(Date.now() - 7200 * 1000).toISOString();
  db.prepare(
    `INSERT INTO messages (id, group_id, sender_device_id, sender_name, text, timestamp, hlc)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run('msg_old', group.id, 'dev_bob', 'Bob', 'Expired message', twoHoursAgo, '000000000000001-0000-dev_bob');

  expenses.addMessage(group.id, 'dev_bob', 'Bob', 'Fresh message', clock);

  const deletedCount = expenses.setChatRetention(group.id, 3600);
  assert.equal(deletedCount, 1);
  assert.equal(expenses.getChatRetention(group.id), 3600);

  // Sync merge must NOT resurrect expired messages from a peer
  const merged = expenses.mergeMessagesBatch(
    group.id,
    [
      {
        id: 'msg_resurrect',
        sender_device_id: 'dev_bob',
        sender_name: 'Bob',
        text: 'Zombie old message',
        timestamp: twoHoursAgo,
        hlc: '000000000000002-0000-dev_bob',
      },
    ],
    clock
  );
  assert.equal(merged, 0);

  const visible = expenses.listMessages(group.id);
  assert.equal(visible.length, 1);
  assert.equal(visible[0].text, 'Fresh message');

  const summaries = expenses.getChatSummaries();
  assert.equal(summaries[group.id].count, 1);
  assert.equal(summaries[group.id].lastSenderId, 'dev_bob');
});

test('Recurring bills generate due expenses and advance next_due_date past today', () => {
  const clock = new HybridLogicalClock('dev_alice');
  const group = expenses.createGroup('Flat Bills', 'dev_alice', 'Alice');
  const members = expenses.listMembers(group.id);

  // Schedule from 5 days ago with WEEKLY frequency -> due date +7d may be future; use 14 days ago so first next_due_date is <= today!
  const twoWeeksAgo = new Date(Date.now() - 14 * 86400 * 1000).toISOString().split('T')[0];
  expenses.addRecurringExpense({
    groupId: group.id,
    description: 'Fiber WiFi',
    amount: 799,
    paidBy: members[0].id,
    splitBetween: [members[0].id],
    category: 'Utilities',
    frequency: 'WEEKLY',
    firstDueDate: twoWeeksAgo,
  });

  const generated = expenses.processDueRecurringExpenses(clock, 'dev_alice');
  assert.equal(generated, 1);

  const list = expenses.listExpenses(group.id);
  assert.equal(list.length, 1);
  assert.equal(list[0].description, 'Fiber WiFi');

  const rec = expenses.listRecurringExpenses(group.id)[0];
  const today = new Date().toISOString().split('T')[0];
  assert.ok(rec.next_due_date > today);
});

test('Full JSON backup export and restore round-trips groups, expenses, messages, and archives', () => {
  const clock = new HybridLogicalClock('dev_alice');
  const group = expenses.createGroup('Backup Test', 'dev_alice', 'Alice');
  const members = expenses.listMembers(group.id);
  expenses.addExpense(clock, {
    groupId: group.id,
    description: 'Tea',
    amount: 50,
    paidBy: members[0].id,
    splitBetween: [members[0].id],
    category: 'Dining out',
    date: '2026-11-25',
    deviceId: 'dev_alice',
  });
  expenses.setGroupArchived(group.id, true);

  const snapshot = expenses.exportFullBackupJson('dev_alice');
  assert.equal(snapshot.app, 'SettleMint');
  assert.equal(snapshot.version, 2);
  assert.ok(snapshot.archived_groups.includes(group.id));

  // Clear DB tables and restore
  db.exec('DELETE FROM group_archives; DELETE FROM messages; DELETE FROM expenses; DELETE FROM members; DELETE FROM groups;');
  assert.equal(expenses.listGroups().length, 0);

  const restoreRes = expenses.importFullBackupJson(clock, snapshot);
  assert.equal(restoreRes.success, true);
  assert.ok(restoreRes.groups >= 1);
  assert.ok(restoreRes.expenses >= 1);

  const restored = expenses.listGroups().find((g) => g.id === group.id);
  assert.ok(restored);
  assert.equal(restored.archived, true);
});

test('Splitwise pairwise debts do not merge chain debts or involve excluded members', () => {
  const clock = new HybridLogicalClock('dev_a');
  const group = expenses.createGroup('Chain Trip', 'dev_a', 'Alice', [
    { name: 'Bob', deviceId: 'dev_b' },
    { name: 'Cara', deviceId: 'dev_c' },
    { name: 'Dan', deviceId: 'dev_d' },
  ]);

  const byName = Object.fromEntries(expenses.listMembers(group.id).map((m) => [m.name, m.id]));

  // 1. Bob pays ₹2,000 solely for Alice (Dan and Cara excluded -> Alice owes Bob ₹2,000)
  expenses.addExpense(clock, {
    groupId: group.id,
    description: 'Hotel',
    amount: 2000,
    paidBy: byName.Bob,
    splitBetween: [byName.Alice],
    category: 'General',
    date: '2026-12-01',
    deviceId: 'dev_b',
  });

  // 2. Cara pays ₹1,000 solely for Bob (Dan and Alice excluded -> Bob owes Cara ₹1,000)
  expenses.addExpense(clock, {
    groupId: group.id,
    description: 'Flights',
    amount: 1000,
    paidBy: byName.Cara,
    splitBetween: [byName.Bob],
    category: 'Transportation',
    date: '2026-12-01',
    deviceId: 'dev_c',
  });

  // 3. Expense shared by A, B, C equally (Dan excluded -> Dan balance must stay 0)
  expenses.addExpense(clock, {
    groupId: group.id,
    description: 'Cab (no Dan)',
    amount: 300,
    paidBy: byName.Alice,
    splitBetween: [byName.Alice, byName.Bob, byName.Cara],
    category: 'Transportation',
    date: '2026-12-01',
    deviceId: 'dev_a',
  });

  const balances = expenses.computeBalances(group.id);
  assert.equal(balances[byName.Dan], 0);

  // Pairwise debts remain direct (not pooled across A->B and B->C),
  // while A->B nets against B->A (₹100 from cab) = A owes B ₹1,900; C owes A ₹100; B owes C ₹1,000.
  let pairwise = expenses.computePairwiseDebts(group.id);
  const findPair = (list, fromId, toId) => list.find((s) => s.from === fromId && s.to === toId);

  assert.equal(findPair(pairwise, byName.Alice, byName.Bob)?.amount, 1900);
  assert.equal(findPair(pairwise, byName.Bob, byName.Cara)?.amount, 1000);
  assert.equal(findPair(pairwise, byName.Cara, byName.Alice)?.amount, 100);
  assert.equal(pairwise.some((s) => s.from === byName.Dan || s.to === byName.Dan), false);

  // Simplify debts merges chain into minimal transfers when explicitly requested
  const simplified = expenses.simplifyDebts(group.id);
  assert.equal(simplified.length < pairwise.length, true);
  assert.equal(simplified.some((s) => s.from === byName.Dan || s.to === byName.Dan), false);

  // Partial settlement: Alice pays ₹400 toward Bob (instead of full ₹1,900)
  expenses.settleDebt(clock, {
    groupId: group.id,
    payerMemberId: byName.Alice,
    receiverMemberId: byName.Bob,
    amount: 400,
    deviceId: 'dev_a',
  });

  pairwise = expenses.computePairwiseDebts(group.id);
  assert.equal(findPair(pairwise, byName.Alice, byName.Bob)?.amount, 1500);
  assert.equal(findPair(pairwise, byName.Bob, byName.Cara)?.amount, 1000);
  assert.equal(findPair(pairwise, byName.Cara, byName.Alice)?.amount, 100);
  assert.equal(pairwise.some((s) => s.from === byName.Dan || s.to === byName.Dan), false);
});

test('Multi-payer Wifi + Milk + Maid Food (Nisha excluded) computes exact balances and pairwise debts', () => {
  const clock = new HybridLogicalClock('dev_chandan');
  const group = expenses.createGroup('Flat Group', 'dev_chandan', 'Chandan', [
    { name: 'Nisha', deviceId: 'dev_nisha' },
    { name: 'Ujjwal', deviceId: 'dev_ujjwal' },
    { name: 'Fourth', deviceId: 'dev_fourth' },
  ]);

  const byName = Object.fromEntries(expenses.listMembers(group.id).map((m) => [m.name, m.id]));

  // 1. Wifi ₹1296 paid by Nisha (896) and Chandan (400), split equally among 4 (₹324 each)
  expenses.addExpense(clock, {
    groupId: group.id,
    description: 'Wifi',
    amount: 1296,
    paidBy: JSON.stringify([
      { memberId: byName.Chandan, amount: 400 },
      { memberId: byName.Nisha, amount: 896 },
    ]),
    splitBetween: [byName.Chandan, byName.Nisha, byName.Ujjwal, byName.Fourth],
    category: 'General',
    date: '2026-11-29',
    deviceId: 'dev_chandan',
  });

  // 2. Milk and groceries ₹582 paid by Nisha, split equally among 4 (₹145.50 each)
  expenses.addExpense(clock, {
    groupId: group.id,
    description: 'Milk and groceries',
    amount: 582,
    paidBy: byName.Nisha,
    splitBetween: [byName.Chandan, byName.Nisha, byName.Ujjwal, byName.Fourth],
    category: 'General',
    date: '2026-11-30',
    deviceId: 'dev_nisha',
  });

  // 3. Milk ₹38 paid by Ujjwal, split equally among 4 (₹9.50 each)
  expenses.addExpense(clock, {
    groupId: group.id,
    description: 'Milk',
    amount: 38,
    paidBy: byName.Ujjwal,
    splitBetween: [byName.Chandan, byName.Nisha, byName.Ujjwal, byName.Fourth],
    category: 'General',
    date: '2026-12-01',
    deviceId: 'dev_ujjwal',
  });

  // 4. Maid Food ₹1400 paid by Ujjwal, Nisha excluded (split among 3: ₹466.67 each)
  expenses.addExpense(clock, {
    groupId: group.id,
    description: 'Maid Food',
    amount: 1400,
    paidBy: byName.Ujjwal,
    splitBetween: [byName.Chandan, byName.Ujjwal, byName.Fourth],
    category: 'General',
    date: '2026-12-01',
    deviceId: 'dev_ujjwal',
  });

  const balances = expenses.computeBalances(group.id);
  assert.equal(balances[byName.Chandan], -545.67);
  assert.equal(balances[byName.Nisha], 999);
  assert.equal(balances[byName.Ujjwal], 492.33);
  assert.equal(balances[byName.Fourth], -945.67);

  const pairwise = expenses.computePairwiseDebts(group.id);
  const findPair = (fromId, toId) => pairwise.find((s) => s.from === fromId && s.to === toId);

  assert.equal(findPair(byName.Chandan, byName.Ujjwal)?.amount, 438.17);
  assert.equal(findPair(byName.Chandan, byName.Nisha)?.amount, 145.5);
  assert.equal(findPair(byName.Fourth, byName.Chandan)?.amount, 38);
  assert.equal(findPair(byName.Fourth, byName.Ujjwal)?.amount, 476.17);
  assert.equal(findPair(byName.Fourth, byName.Nisha)?.amount, 431.5);
  assert.equal(findPair(byName.Ujjwal, byName.Nisha)?.amount, 422);
});

test('getChatSummaries ignores orphaned deleted groups and includes message tail metadata', () => {
  const clock = new HybridLogicalClock('dev_chat_a');
  const g1 = expenses.createGroup('Active Chat Group', 'dev_chat_a', 'Alice');
  const orphanGroupId = 'deleted-group-999';

  // Insert orphaned message for non-existent group + active group messages
  db.prepare(
    `INSERT INTO messages (id, group_id, sender_device_id, sender_name, text, timestamp, hlc)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run('m_orphan', orphanGroupId, 'dev_chat_b', 'Bob', 'Ghost message', '2026-12-01T10:00:00.000Z', clock.tick());

  expenses.addMessage(g1.id, 'dev_chat_b', 'Bob', 'Hello', clock);
  expenses.addMessage(g1.id, 'dev_chat_a', 'Alice', 'Hi Bob', clock);

  const summaries = expenses.getChatSummaries();
  assert.equal(summaries[orphanGroupId], undefined);
  assert.ok(summaries[g1.id]);
  assert.equal(summaries[g1.id].count, 2);
  assert.equal(summaries[g1.id].lastSenderId, 'dev_chat_a');
  assert.equal(Array.isArray(summaries[g1.id].tail), true);
  assert.equal(summaries[g1.id].tail.length, 2);
});
