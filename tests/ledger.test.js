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
