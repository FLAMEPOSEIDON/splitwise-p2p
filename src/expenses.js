/**
 * expenses.js — Core Splitwise-style business logic with CSV Import/Export.
 *
 * Responsible for:
 *  - Creating/joining groups
 *  - Adding, editing, deleting expenses (all local writes, HLC-stamped)
 *  - Categorization (Groceries, Dining out, Rent, Cleaning, General, etc.)
 *  - Date support
 *  - Equal & custom/unequal share splits
 *  - Computing each member's balance in INR (₹)
 *  - Simplifying debts into the minimum number of payments
 *  - Full Splitwise CSV Import and Export
 */

const { randomUUID } = require('node:crypto');
const { db } = require('./db');
const { compareHLC } = require('./hlc');

/**
 * Create a new group. Returns the group object.
 */
function createGroup(name, deviceId, memberName, initialMembers = []) {
  const groupId = randomUUID();
  const now = new Date().toISOString();
  const hlc = `${String(Date.now()).padStart(15, '0')}-0000-${deviceId || 'local'}`;

  db.prepare(
    `INSERT INTO groups (id, name, created_by, created_at, updated_hlc) VALUES (?, ?, ?, ?, ?)`
  ).run(groupId, name, deviceId, now, hlc);

  addMember(groupId, memberName, deviceId);

  if (Array.isArray(initialMembers)) {
    for (const m of initialMembers) {
      if (m && m.name && String(m.name).trim()) {
        const devId = m.deviceId ? String(m.deviceId).trim() : '';
        addMember(groupId, String(m.name).trim(), devId || null);
      }
    }
  }

  return { id: groupId, name, created_by: deviceId, created_at: now, updated_hlc: hlc };
}

/**
 * Add a member (yourself, or a peer discovered during sync) to a group.
 */
function addMember(groupId, name, deviceId) {
  const id = randomUUID();
  const now = new Date().toISOString();

  try {
    db.prepare(
      `INSERT INTO members (id, group_id, name, device_id, joined_at)
       VALUES (?, ?, ?, ?, ?)`
    ).run(id, groupId, name, deviceId || `dev_${randomUUID().slice(0, 8)}`, now);
  } catch (err) {
    if (!String(err.message).includes('UNIQUE')) throw err;
  }
}

function upsertMember(id, groupId, name, deviceId, joinedAt) {
  const trimmedName = (name && String(name).trim()) ? String(name).trim() : 'Unknown';
  const devId = deviceId || `dev_${randomUUID().slice(0, 8)}`;
  const jAt = joinedAt || new Date().toISOString();
  if (isMemberRemoved(groupId, id, devId)) return;
  const existing = db.prepare(`SELECT id FROM members WHERE group_id = ? AND device_id = ?`).get(groupId, devId);
  if (existing) {
    db.prepare(`UPDATE members SET name = ? WHERE id = ?`).run(trimmedName, existing.id);
    return;
  }
  db.prepare(
    `INSERT OR REPLACE INTO members (id, group_id, name, device_id, joined_at) VALUES (?, ?, ?, ?, ?)`
  ).run(id || randomUUID(), groupId, trimmedName, devId, jAt);
}

function isMemberRemoved(groupId, memberId, deviceId) {
  if (!groupId) return false;
  try {
    if (memberId) {
      const byMem = db.prepare(`SELECT 1 FROM member_removals WHERE group_id = ? AND member_id = ? LIMIT 1`).get(groupId, memberId);
      if (byMem) return true;
    }
    if (deviceId) {
      const byDev = db.prepare(`SELECT 1 FROM member_removals WHERE group_id = ? AND device_id = ? LIMIT 1`).get(groupId, deviceId);
      if (byDev) return true;
    }
  } catch (_) {}
  return false;
}

function clearMemberRemoval(groupId, deviceId) {
  if (!groupId || !deviceId) return;
  try {
    db.prepare(`DELETE FROM member_removals WHERE group_id = ? AND device_id = ?`).run(groupId, deviceId);
  } catch (_) {}
}

function listFormerMembers(groupId) {
  if (!groupId) return [];
  try {
    return db.prepare(
      `SELECT id, group_id, member_id, device_id, name, removed_by, removed_at FROM member_removals WHERE group_id = ? ORDER BY removed_at DESC`
    ).all(groupId);
  } catch (_) {
    return [];
  }
}

function recordMemberRemoval(groupId, memberId, deviceId, name, removedBy, removedAt) {
  if (!groupId || (!memberId && !deviceId)) return null;
  const ts = removedAt || new Date().toISOString();
  const remId = `rem_${groupId}_${memberId || deviceId}`;
  try {
    db.prepare(
      `INSERT OR REPLACE INTO member_removals (id, group_id, member_id, device_id, name, removed_by, removed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(remId, groupId, memberId || '', deviceId || '', name || 'Member', removedBy || '', ts);
  } catch (_) {}
  return { id: remId, group_id: groupId, member_id: memberId || '', device_id: deviceId || '', name: name || 'Member', removed_by: removedBy || '', removed_at: ts };
}

function removeMemberFromGroup(groupId, targetMemberId, actorDeviceId) {
  if (!groupId || !targetMemberId) return { success: false, error: 'Missing group or member ID' };
  const group = getGroup(groupId);
  if (!group) return { success: false, error: 'Group not found' };
  const target = db.prepare(`SELECT * FROM members WHERE id = ? AND group_id = ?`).get(targetMemberId, groupId);
  if (!target) return { success: false, error: 'Member not found' };

  const isSelfLeave = Boolean(actorDeviceId && target.device_id === actorDeviceId);
  const isOwner = Boolean(group.created_by && actorDeviceId && group.created_by === actorDeviceId);
  if (!isSelfLeave && !isOwner) {
    return { success: false, error: 'Only the group owner can remove other members' };
  }

  const removedAt = new Date().toISOString();
  const removal = recordMemberRemoval(groupId, target.id, target.device_id, target.name, actorDeviceId || '', removedAt);
  db.prepare(`DELETE FROM members WHERE id = ? AND group_id = ?`).run(target.id, groupId);

  const actType = isSelfLeave ? 'MEMBER_LEFT' : 'MEMBER_REMOVED';
  const actTitle = isSelfLeave ? `${target.name} left the group` : `${target.name} was removed`;
  logActivity(groupId, actType, '🚪', actTitle, `from "${group.name}"`, null, 0, removedAt, removedAt.split('T')[0]);

  return {
    success: true,
    groupId,
    memberId: target.id,
    deviceId: target.device_id,
    name: target.name,
    removedBy: actorDeviceId || '',
    removedAt,
    selfLeft: isSelfLeave,
    removal,
  };
}

function applyRemoteMemberRemoval(groupId, memberId, deviceId, name, removedBy, removedAt, myDeviceId) {
  if (!groupId || (!memberId && !deviceId)) return false;
  const group = getGroup(groupId);
  if (!group) return false;
  const isSelfLeave = Boolean(removedBy && deviceId && removedBy === deviceId);
  const isOwnerAction = Boolean(removedBy && group.created_by && removedBy === group.created_by);
  if (!isSelfLeave && !isOwnerAction) return false;

  if (myDeviceId && deviceId === myDeviceId) {
    markGroupLeftLocally(groupId, group.name || 'Group');
    return true;
  }

  const target = memberId
    ? db.prepare(`SELECT id, name, device_id FROM members WHERE id = ? AND group_id = ?`).get(memberId, groupId)
    : db.prepare(`SELECT id, name, device_id FROM members WHERE group_id = ? AND device_id = ?`).get(groupId, deviceId);
  if (!target && isMemberRemoved(groupId, memberId, deviceId)) return false;

  const finalMemId = (target && target.id) || memberId || '';
  const finalDevId = (target && target.device_id) || deviceId || '';
  const finalName = (target && target.name) || name || 'Member';
  const ts = removedAt || new Date().toISOString();

  recordMemberRemoval(groupId, finalMemId, finalDevId, finalName, removedBy || '', ts);
  if (target) {
    db.prepare(`DELETE FROM members WHERE id = ? AND group_id = ?`).run(target.id, groupId);
  } else if (finalDevId) {
    db.prepare(`DELETE FROM members WHERE group_id = ? AND device_id = ?`).run(groupId, finalDevId);
  }
  const actType = isSelfLeave ? 'MEMBER_LEFT' : 'MEMBER_REMOVED';
  const actTitle = isSelfLeave ? `${finalName} left the group` : `${finalName} was removed`;
  logActivity(groupId, actType, '🚪', actTitle, `from "${group.name}"`, null, 0, ts, ts.split('T')[0]);
  return true;
}

function markGroupLeftLocally(groupId, groupName) {
  if (!groupId) return;
  const ts = new Date().toISOString();
  const gName = groupName || getGroupName(groupId);
  deleteGroup(groupId, true);
  try {
    db.prepare(
      `INSERT OR REPLACE INTO group_invites (group_id, group_name, inviter_name, inviter_device_id, received_at, status)
       VALUES (?, ?, '', '', ?, 'LEFT')`
    ).run(groupId, gName || 'Group', ts);
  } catch (_) {}
  logActivity('', 'GROUP_LEFT', '🚪', 'Left group', `You left "${gName}"`, null, 0, ts, ts.split('T')[0]);
}

function leaveGroup(groupId, myDeviceId) {
  if (!groupId) return { success: false, error: 'Missing group ID' };
  const group = getGroup(groupId);
  if (!group) return { success: false, error: 'Group not found' };
  const me = myDeviceId
    ? db.prepare(`SELECT id, name, device_id FROM members WHERE group_id = ? AND device_id = ?`).get(groupId, myDeviceId)
    : null;
  const removedAt = new Date().toISOString();
  const memberId = me ? me.id : '';
  const memberName = me ? me.name : '';
  const gName = group.name || 'Group';
  const removal = {
    id: `rem_${groupId}_${memberId || myDeviceId}`,
    group_id: groupId,
    member_id: memberId,
    device_id: myDeviceId || '',
    name: memberName || 'Member',
    removed_by: myDeviceId || '',
    removed_at: removedAt,
  };
  markGroupLeftLocally(groupId, gName);
  return {
    success: true,
    groupId,
    groupName: gName,
    memberId,
    deviceId: myDeviceId || '',
    name: memberName || 'Member',
    removedBy: myDeviceId || '',
    removedAt,
    selfLeft: true,
    removal,
  };
}

function claimMemberSlot(hlcClock, groupId, targetMemberId, myDeviceId, myName) {
  if (!groupId || !targetMemberId || !myDeviceId) return { success: false, error: 'Missing fields' };
  const trimmedName = (myName && String(myName).trim()) ? String(myName).trim() : 'Me';
  const existingSelf = db.prepare(`SELECT id FROM members WHERE group_id = ? AND device_id = ?`).get(groupId, myDeviceId);
  let removedMemberId = null;

  if (existingSelf && existingSelf.id !== targetMemberId) {
    removedMemberId = existingSelf.id;
    const exps = db.prepare(`SELECT id, paid_by, split_between FROM expenses WHERE group_id = ?`).all(groupId);
    for (const exp of exps) {
      let paidBy = exp.paid_by;
      let splitStr = exp.split_between;
      let changed = false;
      if (paidBy === removedMemberId) {
        paidBy = targetMemberId;
        changed = true;
      } else if (paidBy && paidBy.includes(removedMemberId)) {
        paidBy = paidBy.split(`"${removedMemberId}"`).join(`"${targetMemberId}"`);
        changed = true;
      }
      if (splitStr && splitStr.includes(removedMemberId)) {
        splitStr = splitStr.split(`"${removedMemberId}"`).join(`"${targetMemberId}"`);
        changed = true;
      }
      if (changed) {
        const nextHlc = hlcClock ? hlcClock.tick() : `${Date.now()}-0000-${myDeviceId}`;
        db.prepare(`UPDATE expenses SET paid_by = ?, split_between = ?, updated_hlc = ? WHERE id = ?`).run(paidBy, splitStr, nextHlc, exp.id);
      }
    }
    db.prepare(`DELETE FROM members WHERE id = ?`).run(removedMemberId);
  }

  db.prepare(`UPDATE members SET device_id = ?, name = ? WHERE id = ? AND group_id = ?`).run(myDeviceId, trimmedName, targetMemberId, groupId);
  return { success: true, claimedMemberId: targetMemberId, removedMemberId };
}

/**
 * Find or create a member by name in a group
 */
function getOrCreateMember(groupId, name, deviceId) {
  const existing = db.prepare(
    `SELECT * FROM members WHERE group_id = ? AND LOWER(TRIM(name)) = LOWER(TRIM(?))`
  ).get(groupId, name);

  if (existing) return existing;

  const id = randomUUID();
  const now = new Date().toISOString();
  const devId = deviceId || `dev_${randomUUID().slice(0, 8)}`;
  try {
    db.prepare(
      `INSERT INTO members (id, group_id, name, device_id, joined_at)
       VALUES (?, ?, ?, ?, ?)`
    ).run(id, groupId, name.trim(), devId, now);
    return { id, group_id: groupId, name: name.trim(), device_id: devId, joined_at: now };
  } catch (_) {
    return db.prepare(`SELECT * FROM members WHERE group_id = ? AND LOWER(TRIM(name)) = LOWER(TRIM(?))`).get(groupId, name);
  }
}

function joinGroupStub(groupId, deviceId, yourName) {
  clearMemberRemoval(groupId, deviceId);
  const existing = getGroup(groupId);
  if (!existing) {
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO groups (id, name, created_by, created_at, updated_hlc) VALUES (?, ?, ?, ?, ?)`
    ).run(groupId, '(syncing...)', deviceId, now, '');
  }
  addMember(groupId, yourName, deviceId);
}

function updateMemberNameForDevice(deviceId, newName) {
  if (!deviceId || !newName || !newName.trim()) return 0;
  const res = db.prepare(`UPDATE members SET name = ? WHERE device_id = ?`).run(newName.trim(), deviceId);
  return res.changes || 0;
}

function updateGroupInfo(groupId, name, createdBy, createdAt, updatedHlc = '') {
  const cur = getGroup(groupId);
  const incomingValid = name && name.trim() && name.trim().toLowerCase() !== '(syncing...)';
  const curValid = cur && cur.name && cur.name.trim() && cur.name.trim().toLowerCase() !== '(syncing...)';

  let finalName = '(syncing...)';
  const safeIncomingHlc = updatedHlc ? String(updatedHlc).trim() : '';
  const safeCurrentHlc = (cur && cur.updated_hlc) ? String(cur.updated_hlc).trim() : '';
  let finalHlc = '';
  if (safeIncomingHlc && safeCurrentHlc) {
    finalHlc = compareHLC(safeIncomingHlc, safeCurrentHlc) > 0 ? safeIncomingHlc : safeCurrentHlc;
  } else {
    finalHlc = safeIncomingHlc || safeCurrentHlc;
  }
  if (incomingValid && !curValid) {
    finalName = name.trim();
  } else if (!incomingValid && curValid) {
    finalName = cur.name.trim();
  } else if (incomingValid && curValid) {
    if (safeIncomingHlc && safeCurrentHlc) {
      finalName = compareHLC(safeIncomingHlc, safeCurrentHlc) > 0 ? name.trim() : cur.name.trim();
    } else {
      finalName = name.trim();
    }
  }

  db.prepare(
    `INSERT INTO groups (id, name, created_by, created_at, updated_hlc) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name,
       created_by = excluded.created_by,
       created_at = excluded.created_at,
       updated_hlc = excluded.updated_hlc`
  ).run(
    groupId,
    finalName,
    createdBy || (cur && cur.created_by) || '',
    createdAt || (cur && cur.created_at) || new Date().toISOString(),
    finalHlc
  );
}

function deleteGroup(groupId, skipActivityLog = false) {
  if (!groupId) return;
  const gName = getGroupName(groupId);
  db.prepare('DELETE FROM expenses WHERE group_id = ?').run(groupId);
  db.prepare('DELETE FROM members WHERE group_id = ?').run(groupId);
  try { db.prepare('DELETE FROM member_removals WHERE group_id = ?').run(groupId); } catch (_) {}
  db.prepare('DELETE FROM sync_state WHERE group_id = ?').run(groupId);
  db.prepare('DELETE FROM activity_log WHERE group_id = ?').run(groupId);
  try { db.prepare('DELETE FROM messages WHERE group_id = ?').run(groupId); } catch (_) {}
  try { db.prepare('DELETE FROM group_invites WHERE group_id = ?').run(groupId); } catch (_) {}
  try { db.prepare('DELETE FROM chat_clear_state WHERE group_id = ?').run(groupId); } catch (_) {}
  try { db.prepare('DELETE FROM chat_retention WHERE group_id = ?').run(groupId); } catch (_) {}
  try { db.prepare('DELETE FROM group_archives WHERE group_id = ?').run(groupId); } catch (_) {}
  try { db.prepare('DELETE FROM group_meta WHERE group_id = ?').run(groupId); } catch (_) {}
  try { db.prepare('DELETE FROM recurring_expenses WHERE group_id = ?').run(groupId); } catch (_) {}
  db.prepare('DELETE FROM groups WHERE id = ?').run(groupId);
  if (!skipActivityLog) {
    logActivity('', 'GROUP_DELETED', '🗑️', 'Group deleted', `"${gName}" and all its data were deleted`, null, 0, new Date().toISOString(), new Date().toISOString().split('T')[0]);
  }
}

function sanitizeGroupType(raw) {
  const t = raw ? String(raw).trim().toLowerCase() : 'other';
  return (t === 'trip' || t === 'home' || t === 'couple' || t === 'other') ? t : 'other';
}

function hasGroupMetaRow(groupId) {
  if (!groupId) return false;
  try {
    return Boolean(db.prepare(`SELECT 1 FROM group_meta WHERE group_id = ? LIMIT 1`).get(String(groupId).trim()));
  } catch (_) {
    return false;
  }
}

function setGroupMeta(groupId, groupType, icon = '', tripStart = '', tripEnd = '', hlcClock = null) {
  if (!groupId || !String(groupId).trim()) return { group_type: 'other', icon: '', trip_start: '', trip_end: '' };
  const gid = String(groupId).trim();
  const cleanType = sanitizeGroupType(groupType);
  const cleanIcon = (icon && String(icon).trim().toLowerCase() !== 'null') ? String(icon).trim().slice(0, 16) : '';
  const cleanStart = (cleanType === 'trip' && tripStart && String(tripStart).trim().toLowerCase() !== 'null') ? String(tripStart).trim() : '';
  const cleanEnd = (cleanType === 'trip' && tripEnd && String(tripEnd).trim().toLowerCase() !== 'null') ? String(tripEnd).trim() : '';
  db.prepare(
    `INSERT OR REPLACE INTO group_meta (group_id, group_type, icon, trip_start, trip_end, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(gid, cleanType, cleanIcon, cleanStart, cleanEnd, new Date().toISOString());
  try {
    let nextHlc = hlcClock ? hlcClock.tick() : `${String(Date.now()).padStart(15, '0')}-0000-meta`;
    if (!hlcClock) {
      const curRow = db.prepare(`SELECT updated_hlc FROM groups WHERE id = ?`).get(gid);
      const curHlc = curRow && curRow.updated_hlc ? String(curRow.updated_hlc).trim() : '';
      if (curHlc && compareHLC(nextHlc, curHlc) <= 0) {
        const dash = curHlc.indexOf('-');
        const curMs = dash > 0 ? (parseInt(curHlc.slice(0, dash), 10) || 0) : 0;
        nextHlc = `${String(Math.max(Date.now(), curMs + 1)).padStart(15, '0')}-0001-meta`;
      }
    }
    db.prepare(`UPDATE groups SET updated_hlc = ? WHERE id = ?`).run(nextHlc, gid);
  } catch (_) {}
  return { group_type: cleanType, icon: cleanIcon, trip_start: cleanStart, trip_end: cleanEnd };
}

function upsertGroupMetaFromRemote(groupId, groupType, icon = '', tripStart = '', tripEnd = '', remoteUpdatedHlc = '', localUpdatedHlcBeforeUpdate = null) {
  if (!groupId || !String(groupId).trim()) return false;
  const gid = String(groupId).trim();
  const cleanType = sanitizeGroupType(groupType);
  const cleanIcon = (icon && String(icon).trim().toLowerCase() !== 'null') ? String(icon).trim().slice(0, 16) : '';
  const cleanStart = (cleanType === 'trip' && tripStart && String(tripStart).trim().toLowerCase() !== 'null') ? String(tripStart).trim() : '';
  const cleanEnd = (cleanType === 'trip' && tripEnd && String(tripEnd).trim().toLowerCase() !== 'null') ? String(tripEnd).trim() : '';

  const safeRemoteHlc = remoteUpdatedHlc ? String(remoteUpdatedHlc).trim() : '';
  let safeLocalHlc = '';
  if (localUpdatedHlcBeforeUpdate !== null && localUpdatedHlcBeforeUpdate !== undefined) {
    safeLocalHlc = String(localUpdatedHlcBeforeUpdate).trim();
  } else {
    const row = db.prepare(`SELECT updated_hlc FROM groups WHERE id = ?`).get(gid);
    safeLocalHlc = row && row.updated_hlc ? String(row.updated_hlc).trim() : '';
  }

  const remoteIsNewer = Boolean(safeRemoteHlc && (!safeLocalHlc || compareHLC(safeRemoteHlc, safeLocalHlc) > 0));
  const remoteHasCustomMeta = cleanType !== 'other' || Boolean(cleanIcon) || Boolean(cleanStart) || Boolean(cleanEnd);
  const hasLocal = hasGroupMetaRow(gid);

  if (!remoteIsNewer && (hasLocal || !remoteHasCustomMeta)) {
    return false;
  }

  const cur = getGroupMeta(gid);
  const changed = !hasLocal
    || cur.group_type !== cleanType
    || cur.icon !== cleanIcon
    || cur.trip_start !== cleanStart
    || cur.trip_end !== cleanEnd;

  if (changed) {
    db.prepare(
      `INSERT OR REPLACE INTO group_meta (group_id, group_type, icon, trip_start, trip_end, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(gid, cleanType, cleanIcon, cleanStart, cleanEnd, new Date().toISOString());
  }
  return changed;
}

function getGroupMeta(groupId) {
  const fallback = { group_type: 'other', icon: '', trip_start: '', trip_end: '' };
  if (!groupId) return fallback;
  try {
    const row = db.prepare(`SELECT group_type, icon, trip_start, trip_end FROM group_meta WHERE group_id = ?`).get(groupId);
    if (!row) return fallback;
    return {
      group_type: sanitizeGroupType(row.group_type),
      icon: row.icon || '',
      trip_start: row.trip_start || '',
      trip_end: row.trip_end || '',
    };
  } catch (_) {
    return fallback;
  }
}

function getGroup(groupId) {
  const g = db.prepare(`SELECT * FROM groups WHERE id = ?`).get(groupId);
  if (!g) return g;
  return { ...g, ...getGroupMeta(groupId) };
}

function renameGroup(groupId, newName, hlcClock = null) {
  if (!groupId || !newName || !newName.trim()) return null;
  const trimmed = newName.trim();
  const oldName = getGroupName(groupId);
  const nextHlc = hlcClock ? hlcClock.tick() : `${String(Date.now()).padStart(15, '0')}-0000-local`;
  db.prepare(`UPDATE groups SET name = ?, updated_hlc = ? WHERE id = ?`).run(trimmed, nextHlc, groupId);
  logActivity(groupId, 'GROUP_RENAMED', '✏️', 'Group renamed', `Renamed from "${oldName}" to "${trimmed}"`, null, 0, new Date().toISOString(), new Date().toISOString().split('T')[0]);
  return getGroup(groupId);
}

function setGroupArchived(groupId, archived) {
  if (!groupId) return;
  if (archived) {
    db.prepare(`INSERT OR REPLACE INTO group_archives (group_id, archived_at) VALUES (?, ?)`).run(groupId, new Date().toISOString());
  } else {
    db.prepare(`DELETE FROM group_archives WHERE group_id = ?`).run(groupId);
  }
}

function listGroups() {
  let archivedSet = new Set();
  const metaMap = new Map();
  try {
    archivedSet = new Set(db.prepare(`SELECT group_id FROM group_archives`).all().map((r) => r.group_id));
  } catch (_) {}
  try {
    for (const r of db.prepare(`SELECT group_id, group_type, icon, trip_start, trip_end FROM group_meta`).all()) {
      metaMap.set(r.group_id, {
        group_type: sanitizeGroupType(r.group_type),
        icon: r.icon || '',
        trip_start: r.trip_start || '',
        trip_end: r.trip_end || '',
      });
    }
  } catch (_) {}
  return db.prepare(`SELECT * FROM groups ORDER BY created_at DESC`).all().map((g) => ({
    ...g,
    archived: archivedSet.has(g.id),
    ...(metaMap.get(g.id) || { group_type: 'other', icon: '', trip_start: '', trip_end: '' }),
  }));
}

function listMembers(groupId) {
  return db
    .prepare(`SELECT * FROM members WHERE group_id = ? ORDER BY joined_at ASC`)
    .all(groupId);
}

function getMemberName(memberId) {
  if (!memberId) return 'Someone';
  try {
    const row = db.prepare('SELECT name FROM members WHERE id = ?').get(memberId);
    if (row && row.name) return row.name;
    const rem = db.prepare('SELECT name FROM member_removals WHERE member_id = ? LIMIT 1').get(memberId);
    if (rem && rem.name) return `${rem.name} (left)`;
    return 'Someone';
  } catch (_) {
    return 'Someone';
  }
}

function formatPayerNames(paidBy) {
  if (!paidBy) return 'Someone';
  if (typeof paidBy === 'string' && paidBy.startsWith('[')) {
    try {
      const arr = JSON.parse(paidBy);
      return arr.map(p => `${getMemberName(p.memberId)} (₹${Number(p.amount).toFixed(2)})`).join(', ');
    } catch (_) {}
  }
  return getMemberName(paidBy);
}

function getGroupName(groupId) {
  if (!groupId) return 'Group';
  try {
    const row = db.prepare('SELECT name FROM groups WHERE id = ?').get(groupId);
    return row && row.name ? row.name : 'Group';
  } catch (_) {
    return 'Group';
  }
}

function getCategoryIcon(category) {
  if (!category) return '🧾';
  const c = category.toLowerCase();
  if (c === 'swiggy / zomato') return '🛵';
  if (c === 'zepto / blinkit') return '⚡';
  if (c === 'groceries') return '🛒';
  if (c === 'dining out') return '🍽️';
  if (c === 'drinks / chai' || c === 'drinks / coffee') return '☕';
  if (c === 'rent') return '🏠';
  if (c === 'bills' || c === 'utilities') return '💡';
  if (c === 'electricity') return '⚡';
  if (c === 'water') return '💧';
  if (c === 'gas') return '🔥';
  if (c === 'wi-fi' || c === 'internet / wi-fi') return '📶';
  if (c === 'maid / cook') return '👩‍🍳';
  if (c === 'household' || c === 'household supplies') return '🧻';
  if (c === 'cleaning') return '🧹';
  if (c === 'maintenance / repair') return '🔧';
  if (c === 'subscriptions') return '📱';
  if (c === 'cab / auto' || c === 'transportation') return '🚕';
  if (c === 'fuel') return '⛽';
  if (c === 'stay / hotel' || c === 'hotel / stay') return '🏨';
  if (c === 'travel' || c === 'flights / train') return '✈️';
  if (c === 'shopping') return '🛍️';
  if (c === 'entertainment') return '🎬';
  if (c === 'medical') return '🏥';
  if (c === 'gifts') return '🎁';
  if (c === 'payment') return '🤝';
  return '🧾';
}

function logActivity(groupId, type, icon, title, subtitle, amount, rawAmount, timestamp, date) {
  const id = randomUUID();
  const ts = timestamp || new Date().toISOString();
  const d = date || ts.split('T')[0];
  try {
    db.prepare(`
      INSERT INTO activity_log (id, group_id, type, icon, title, subtitle, amount, raw_amount, timestamp, date)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, groupId, type, icon, title, subtitle, amount || null, rawAmount || 0, ts, d);
  } catch (_) {}
}

/**
 * Add an expense.
 * `splitBetween` can be:
 *   - Array of member IDs: ['id1', 'id2'] (Equal split)
 *   - Array of objects: [{ memberId: 'id1', share: 2500 }, { memberId: 'id2', share: 1500 }] (Custom/Exact split)
 */
function addExpense(hlcClock, {
  groupId,
  description,
  amount,
  paidBy,
  splitBetween,
  category = 'General',
  date = null,
  deviceId
}) {
  const id = randomUUID();
  const hlc = hlcClock.tick();
  const expenseDate = date || new Date().toISOString().split('T')[0];

  db.prepare(
    `INSERT INTO expenses
      (id, group_id, description, amount, paid_by, split_between, category, date, created_by_device, hlc, deleted, updated_hlc)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
  ).run(
    id,
    groupId,
    description,
    amount,
    paidBy,
    JSON.stringify(splitBetween),
    category,
    expenseDate,
    deviceId,
    hlc,
    hlc
  );

  // Record initial addition in activity log
  const isPayment = (category && category.toLowerCase() === 'payment') ||
    (description && description.toLowerCase().startsWith('payment:'));
  const payerName = formatPayerNames(paidBy);
  const gName = getGroupName(groupId);
  const amtStr = `₹${Number(amount).toFixed(2)}`;
  if (isPayment) {
    logActivity(groupId, 'PAYMENT_RECORDED', '🤝', `${payerName} recorded payment`, `"${description}" (${amtStr}) in ${gName}`, amtStr, amount, new Date().toISOString(), expenseDate);
  } else {
    logActivity(groupId, 'EXPENSE_ADDED', getCategoryIcon(category), `${payerName} added "${description}"`, `in ${gName} • ${category}`, amtStr, amount, new Date().toISOString(), expenseDate);
  }

  return { id, groupId, description, amount, paidBy, splitBetween, category, date: expenseDate, hlc };
}

function deleteExpense(hlcClock, expenseId) {
  const hlc = hlcClock.tick();

  try {
    const row = db.prepare('SELECT group_id, description, amount, paid_by FROM expenses WHERE id = ?').get(expenseId);
    if (row) {
      const payerName = formatPayerNames(row.paid_by);
      const gName = getGroupName(row.group_id);
      const amtStr = `₹${Number(row.amount).toFixed(2)}`;
      logActivity(row.group_id, 'EXPENSE_DELETED', '🗑️', `${payerName} deleted an expense`, `"${row.description}" (${amtStr}) in ${gName}`, null, 0, new Date().toISOString(), new Date().toISOString().split('T')[0]);
    }
  } catch (_) {}

  db.prepare(`UPDATE expenses SET deleted = 1, updated_hlc = ? WHERE id = ?`).run(
    hlc,
    expenseId
  );
}

function updateExpense(hlcClock, expenseId, {
  description,
  amount,
  paidBy,
  splitBetween,
  category = 'General',
  date = null,
  deviceId
}) {
  const hlc = hlcClock.tick();
  const expenseDate = date || new Date().toISOString().split('T')[0];

  // 1. Fetch previous state before modifying
  let oldGid = '';
  let oldDesc = description;
  let oldAmt = amount;
  try {
    const oldRow = db.prepare('SELECT group_id, description, amount, paid_by FROM expenses WHERE id = ?').get(expenseId);
    if (oldRow) {
      oldGid = oldRow.group_id;
      oldDesc = oldRow.description;
      oldAmt = oldRow.amount;
    }
  } catch (_) {}

  db.prepare(
    `UPDATE expenses SET
       description = ?,
       amount = ?,
       paid_by = ?,
       split_between = ?,
       category = ?,
       date = ?,
       updated_hlc = ?
     WHERE id = ?`
  ).run(
    description,
    amount,
    paidBy,
    JSON.stringify(splitBetween),
    category,
    expenseDate,
    hlc,
    expenseId
  );

  // 2. Log change details to activity_log
  const payerName = formatPayerNames(paidBy);
  const gName = getGroupName(oldGid);
  let changeDetails = 'Updated expense details';
  if (Math.abs(oldAmt - amount) > 0.001 && oldDesc !== description) {
    changeDetails = `Changed "${oldDesc}" to "${description}" & amount from ₹${Number(oldAmt).toFixed(2)} to ₹${Number(amount).toFixed(2)}`;
  } else if (Math.abs(oldAmt - amount) > 0.001) {
    changeDetails = `Changed amount from ₹${Number(oldAmt).toFixed(2)} to ₹${Number(amount).toFixed(2)}`;
  } else if (oldDesc !== description) {
    changeDetails = `Changed name from "${oldDesc}" to "${description}"`;
  }
  const amtStr = `₹${Number(amount).toFixed(2)}`;
  logActivity(oldGid, 'EXPENSE_UPDATED', '✏️', `${payerName} updated "${description}"`, `${changeDetails} in ${gName}`, amtStr, amount, new Date().toISOString(), expenseDate);

  return { id: expenseId, description, amount, paidBy, splitBetween, category, date: expenseDate, updated_hlc: hlc };
}

function listExpenses(groupId, { includeDeleted = false } = {}) {
  const query = includeDeleted
    ? `SELECT * FROM expenses WHERE group_id = ? ORDER BY date DESC, hlc DESC`
    : `SELECT * FROM expenses WHERE group_id = ? AND deleted = 0 ORDER BY date DESC, hlc DESC`;

  return db
    .prepare(query)
    .all(groupId)
    .map((exp) => {
      let split = [];
      try {
        split = JSON.parse(exp.split_between);
      } catch (_) {}
      return {
        ...exp,
        category: exp.category || 'General',
        date: exp.date || exp.hlc.slice(0, 10),
        split_between: split,
      };
    });
}

/**
 * Compute balances in Indian Rupees (INR / ₹)
 * Supports both equal splits and exact custom shares.
 */
function extractExpenseFlows(exp) {
  const split = exp.split_between || [];
  if (split.length === 0) return null;

  const paidMap = {};
  let paidByList = null;
  if (typeof exp.paid_by === 'string' && exp.paid_by.startsWith('[')) {
    try {
      paidByList = JSON.parse(exp.paid_by);
    } catch (_) {}
  } else if (Array.isArray(exp.paid_by)) {
    paidByList = exp.paid_by;
  }

  if (Array.isArray(paidByList)) {
    for (const p of paidByList) {
      if (p && p.memberId) {
        paidMap[p.memberId] = (paidMap[p.memberId] || 0) + (Number(p.amount) || 0);
      }
    }
  } else if (exp.paid_by) {
    paidMap[exp.paid_by] = (paidMap[exp.paid_by] || 0) + exp.amount;
  }

  const shareMap = {};
  const hasCustomShares = split.some(
    (item) => typeof item === 'object' && item !== null && typeof item.share === 'number'
  );

  if (hasCustomShares) {
    for (const item of split) {
      const memId = typeof item === 'object' ? item.memberId : item;
      const share = typeof item === 'object' ? item.share : (exp.amount / split.length);
      shareMap[memId] = (shareMap[memId] || 0) + share;
    }
  } else {
    const share = exp.amount / split.length;
    for (const memberId of split) {
      shareMap[memberId] = (shareMap[memberId] || 0) + share;
    }
  }

  return { paidMap, shareMap };
}

function computeBalances(groupId) {
  const members = listMembers(groupId);
  const expenses = listExpenses(groupId);

  const balances = {};
  for (const m of members) balances[m.id] = 0;

  for (const exp of expenses) {
    const flows = extractExpenseFlows(exp);
    if (!flows) continue;

    for (const [id, paid] of Object.entries(flows.paidMap)) {
      balances[id] = (balances[id] || 0) + paid;
    }
    for (const [id, share] of Object.entries(flows.shareMap)) {
      balances[id] = (balances[id] || 0) - share;
    }
  }

  // Round to 2 decimal places (paisa)
  for (const id of Object.keys(balances)) {
    balances[id] = Math.round(balances[id] * 100) / 100;
  }

  return balances;
}

/**
 * Splitwise-style direct pairwise debts: nets mutual debts between each pair (A <-> B)
 * directly from participating expenses without pooling unrelated members together.
 */
function computePairwiseDebts(groupId) {
  const expenses = listExpenses(groupId);
  // Key is `${a}\0${b}` with a < b; positive means a owes b.
  const pairNet = {};

  for (const exp of expenses) {
    const flows = extractExpenseFlows(exp);
    if (!flows) continue;

    const involved = new Set([...Object.keys(flows.paidMap), ...Object.keys(flows.shareMap)]);
    const creditors = [];
    const debtors = [];
    let totalCred = 0;

    for (const memId of involved) {
      const net = (flows.paidMap[memId] || 0) - (flows.shareMap[memId] || 0);
      if (net > 0.0001) {
        creditors.push({ memberId: memId, amount: net });
        totalCred += net;
      } else if (net < -0.0001) {
        debtors.push({ memberId: memId, amount: -net });
      }
    }

    if (totalCred <= 0.0001) continue;

    for (const d of debtors) {
      for (const c of creditors) {
        if (d.memberId === c.memberId) continue;
        const edgeAmt = d.amount * (c.amount / totalCred);
        if (d.memberId < c.memberId) {
          const key = `${d.memberId}\0${c.memberId}`;
          pairNet[key] = (pairNet[key] || 0) + edgeAmt;
        } else {
          const key = `${c.memberId}\0${d.memberId}`;
          pairNet[key] = (pairNet[key] || 0) - edgeAmt;
        }
      }
    }
  }

  const settlements = [];
  for (const [key, val] of Object.entries(pairNet)) {
    const rounded = Math.round(Math.abs(val) * 100) / 100;
    if (rounded < 0.01) continue;
    const sepIdx = key.indexOf('\0');
    const idA = key.slice(0, sepIdx);
    const idB = key.slice(sepIdx + 1);
    settlements.push({
      from: val > 0 ? idA : idB,
      to: val > 0 ? idB : idA,
      amount: rounded,
    });
  }

  settlements.sort((a, b) => b.amount - a.amount);
  return settlements;
}

/**
 * Greedy debt minimization algorithm (Splitwise Simplify Debts)
 */
function simplifyDebts(groupId) {
  const balances = computeBalances(groupId);

  const creditors = [];
  const debtors = [];

  for (const [memberId, balance] of Object.entries(balances)) {
    if (balance > 0.01) creditors.push({ memberId, amount: balance });
    else if (balance < -0.01) debtors.push({ memberId, amount: -balance });
  }

  creditors.sort((a, b) => b.amount - a.amount);
  debtors.sort((a, b) => b.amount - a.amount);

  const settlements = [];
  let i = 0;
  let j = 0;

  while (i < debtors.length && j < creditors.length) {
    const debtor = debtors[i];
    const creditor = creditors[j];
    const settled = Math.min(debtor.amount, creditor.amount);

    settlements.push({
      from: debtor.memberId,
      to: creditor.memberId,
      amount: Math.round(settled * 100) / 100,
    });

    debtor.amount -= settled;
    creditor.amount -= settled;

    if (debtor.amount < 0.01) i += 1;
    if (creditor.amount < 0.01) j += 1;
  }

  return settlements;
}

function settleDebt(hlcClock, { groupId, payerMemberId, receiverMemberId, amount, deviceId }) {
  const members = listMembers(groupId);
  const payer = members.find((m) => m.id === payerMemberId);
  const receiver = members.find((m) => m.id === receiverMemberId);
  const payerName = payer ? payer.name : 'Payer';
  const receiverName = receiver ? receiver.name : 'Receiver';

  const description = `Payment: ${payerName} paid ${receiverName}`;
  return addExpense(hlcClock, {
    groupId,
    description,
    amount,
    paidBy: payerMemberId,
    splitBetween: [receiverMemberId],
    category: 'Payment',
    date: new Date().toISOString().split('T')[0],
    deviceId,
  });
}

// -------------------------------------------------------------------
// Splitwise CSV Parsing & Import / Export Logic
// -------------------------------------------------------------------

function parseCsvLine(text) {
  const result = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      if (inQuotes && text[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (c === ',' && !inQuotes) {
      result.push(cur.trim());
      cur = '';
    } else {
      cur += c;
    }
  }
  result.push(cur.trim());
  return result;
}

/**
 * Import a full Splitwise export CSV file into a group.
 * Automatically adds members and creates all expenses with their dates and categories.
 */
function importSplitwiseCsv(hlcClock, csvContent, { groupId = null, groupName = 'Flat Expenses', deviceId }) {
  const lines = csvContent.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) throw new Error('CSV file is empty or missing headers');

  // Parse header
  const header = parseCsvLine(lines[0]);
  // Expected: Date, Description, Category, Cost, Currency, Member1, Member2, ...
  if (header.length < 6) throw new Error('Invalid Splitwise CSV format (too few columns)');

  const memberNames = header.slice(5);

  // If no groupId provided, create a new group
  let targetGroupId = groupId;
  if (!targetGroupId) {
    const newGroup = createGroup(groupName, deviceId, memberNames[0] || 'Me');
    targetGroupId = newGroup.id;
  }

  // Ensure all member names exist in this group
  const memberMap = {}; // name -> memberObject
  for (const name of memberNames) {
    const m = getOrCreateMember(targetGroupId, name, deviceId);
    memberMap[name] = m;
  }

  let importedCount = 0;

  for (let idx = 1; idx < lines.length; idx++) {
    const line = lines[idx];
    const row = parseCsvLine(line);
    if (row.length < 6) continue;

    const date = row[0];
    const description = row[1];
    const category = row[2] || 'General';
    const costStr = row[3];
    const cost = parseFloat(costStr);

    // Skip summary / total row
    if (description.toLowerCase().includes('total balance') || isNaN(cost) || cost <= 0) {
      continue;
    }

    const memberValues = {};
    for (let mIdx = 0; mIdx < memberNames.length; mIdx++) {
      const mName = memberNames[mIdx];
      const val = parseFloat(row[5 + mIdx]) || 0;
      memberValues[mName] = val;
    }

    // 1. Payment row handling
    if (category.toLowerCase() === 'payment' || description.toLowerCase().includes(' paid ')) {
      // Find payer (positive value) and receiver (negative value)
      let payerName = null;
      let receiverName = null;
      for (const [name, val] of Object.entries(memberValues)) {
        if (val > 0) payerName = name;
        if (val < 0) receiverName = name;
      }

      if (payerName && receiverName && memberMap[payerName] && memberMap[receiverName]) {
        addExpense(hlcClock, {
          groupId: targetGroupId,
          description: description || `${payerName} paid ${receiverName}`,
          amount: cost,
          paidBy: memberMap[payerName].id,
          splitBetween: [memberMap[receiverName].id],
          category: 'Payment',
          date,
          deviceId,
        });
        importedCount++;
        continue;
      }
    }

    // 2. Normal Expense row handling
    // In Splitwise: V_i = Paid_i - Share_i.
    // For non-payers: Paid_i = 0 => Share_i = -V_i.
    const positiveMembers = [];
    const negativeMembers = [];

    for (const [name, val] of Object.entries(memberValues)) {
      if (val > 0.001) positiveMembers.push({ name, val });
      else if (val < -0.001) negativeMembers.push({ name, share: -val });
    }

    // Single payer (standard case)
    if (positiveMembers.length === 1) {
      const payerName = positiveMembers[0].name;
      const payer = memberMap[payerName];
      if (!payer) continue;

      // Check if all shares are equal
      const splitShares = [];
      let allEqual = true;
      const totalNegShares = negativeMembers.reduce((sum, m) => sum + m.share, 0);
      const payerShare = Math.max(0, Math.round((cost - totalNegShares) * 100) / 100);

      const allMembersInvolved = [...negativeMembers];
      if (payerShare > 0.001) {
        allMembersInvolved.push({ name: payerName, share: payerShare });
      }

      const expectedEqual = Math.round((cost / allMembersInvolved.length) * 100) / 100;
      for (const m of allMembersInvolved) {
        if (Math.abs(m.share - expectedEqual) > 0.1) {
          allEqual = false;
        }
      }

      let splitBetween;
      if (allEqual && allMembersInvolved.length > 0) {
        splitBetween = allMembersInvolved.map((m) => memberMap[m.name].id);
      } else {
        splitBetween = allMembersInvolved.map((m) => ({
          memberId: memberMap[m.name].id,
          share: m.share,
        }));
      }

      addExpense(hlcClock, {
        groupId: targetGroupId,
        description,
        amount: cost,
        paidBy: payer.id,
        splitBetween,
        category,
        date,
        deviceId,
      });
      importedCount++;
    } else if (positiveMembers.length > 1) {
      // Multiple payers: Split into sub-expenses per contributor
      for (const pos of positiveMembers) {
        const payer = memberMap[pos.name];
        if (!payer) continue;

        // Share owed by this payer
        const totalCostShare = cost / memberNames.length;
        const amountPaid = Math.round((pos.val + totalCostShare) * 100) / 100;

        addExpense(hlcClock, {
          groupId: targetGroupId,
          description: `${description} (${pos.name})`,
          amount: amountPaid,
          paidBy: payer.id,
          splitBetween: memberNames.map((n) => memberMap[n].id),
          category,
          date,
          deviceId,
        });
        importedCount++;
      }
    }
  }

  return { groupId: targetGroupId, importedCount, members: Object.values(memberMap) };
}

/**
 * Export group expenses to standard Splitwise CSV format
 */
function exportSplitwiseCsv(groupId) {
  const group = getGroup(groupId);
  if (!group) throw new Error('Group not found');

  const members = listMembers(groupId);
  const expenses = listExpenses(groupId);
  const balances = computeBalances(groupId);

  const header = ['Date', 'Description', 'Category', 'Cost', 'Currency', ...members.map((m) => m.name)];
  const rows = [header.join(',')];

  const memberMap = Object.fromEntries(members.map((m) => [m.id, m.name]));

  for (const exp of expenses.slice().reverse()) {
    const isPayment = exp.category === 'Payment' || exp.description.startsWith('Payment:');
    const cols = [
      exp.date || exp.hlc.slice(0, 10),
      `"${exp.description.replace(/"/g, '""')}"`,
      exp.category || 'General',
      exp.amount.toFixed(2),
      'INR',
    ];

    const split = exp.split_between || [];
    const shareCount = split.length;

    for (const m of members) {
      let val = 0;
      if (exp.paid_by === m.id) {
        val += exp.amount;
      }

      // Check if m is in split
      let memberShare = 0;
      for (const item of split) {
        if (typeof item === 'object' && item !== null && item.memberId === m.id) {
          memberShare = item.share;
        } else if (item === m.id) {
          memberShare = exp.amount / shareCount;
        }
      }
      val -= memberShare;

      cols.push(val.toFixed(2));
    }

    rows.push(cols.join(','));
  }

  // Summary row at the bottom
  const summaryCols = ['Total balance', ' ', ' ', 'INR', ...members.map((m) => (balances[m.id] || 0).toFixed(2))];
  rows.push(summaryCols.join(','));

  return rows.join('\n');
}

/**
 * Retrieve a rich, chronological activity feed of all actions:
 * - Expenses added
 * - Payments settled
 * - Expenses deleted
 * - Members joined
 * - Groups created
 */
function getActivityFeed(limit = 100, targetGroupId = null) {
  const activities = [];

  // 1. Group names & members cache
  const groups = listGroups();
  const groupMap = Object.fromEntries(groups.map((g) => [g.id, g.name]));
  const allMembers = db.prepare(`SELECT * FROM members`).all();
  const memberMap = Object.fromEntries(allMembers.map((m) => [m.id, m.name]));

  // 2. Auto-backfill existing expenses into activity_log if missing
  try {
    const existingExpenses = db.prepare(`
      SELECT e.id, e.group_id, e.description, e.amount, e.paid_by, e.category, e.date, e.hlc, e.deleted
      FROM expenses e
      WHERE NOT EXISTS (
        SELECT 1 FROM activity_log a WHERE a.group_id = e.group_id AND a.title LIKE '%' || e.description || '%'
      )
    `).all();

    for (const exp of existingExpenses) {
      const eGid = exp.group_id;
      const eDesc = exp.description;
      const eAmt = exp.amount;
      const ePayer = memberMap[exp.paid_by] || 'Someone';
      const eCat = exp.category || 'General';
      const eDate = exp.date || new Date().toISOString().split('T')[0];
      const gName = groupMap[eGid] || 'Unknown Group';
      const amtStr = `₹${Number(eAmt).toFixed(2)}`;

      let ts = null;
      try {
        const parts = exp.hlc.split('-');
        const ms = parseInt(parts[0], 10);
        if (!isNaN(ms) && ms > 0) ts = new Date(ms).toISOString();
      } catch (_) {}
      if (!ts) ts = exp.date ? new Date(exp.date).toISOString() : new Date().toISOString();

      const isPay = (eCat && eCat.toLowerCase() === 'payment') || (eDesc && eDesc.toLowerCase().startsWith('payment:'));
      if (exp.deleted) {
        logActivity(eGid, 'EXPENSE_DELETED', '🗑️', `${ePayer} deleted an expense`, `"${eDesc}" (${amtStr}) in ${gName}`, null, 0, ts, eDate);
      } else if (isPay) {
        logActivity(eGid, 'PAYMENT_RECORDED', '🤝', `${ePayer} recorded payment`, `"${eDesc}" (${amtStr}) in ${gName}`, amtStr, eAmt, ts, eDate);
      } else {
        logActivity(eGid, 'EXPENSE_ADDED', getCategoryIcon(eCat), `${ePayer} added "${eDesc}"`, `in ${gName} • ${eCat}`, amtStr, eAmt, ts, eDate);
      }
    }
  } catch (_) {}

  // 3. Query from activity_log table (exclude chat messages from ledger activity feed)
  const actRows = targetGroupId
    ? db.prepare(`SELECT * FROM activity_log WHERE group_id = ? AND type != 'CHAT_MESSAGE' ORDER BY timestamp DESC LIMIT 200`).all(targetGroupId)
    : db.prepare(`SELECT * FROM activity_log WHERE type != 'CHAT_MESSAGE' ORDER BY timestamp DESC LIMIT 250`).all();

  for (const row of actRows) {
    const groupName = groupMap[row.group_id] || 'Unknown Group';
    activities.push({
      id: row.id,
      type: row.type,
      icon: row.icon,
      title: row.title,
      subtitle: row.subtitle,
      amount: row.amount,
      rawAmount: row.raw_amount,
      groupId: row.group_id,
      groupName,
      timestamp: row.timestamp,
      date: row.date,
    });
  }

  // 4. Member joins
  const memberQuery = targetGroupId
    ? db.prepare(`SELECT * FROM members WHERE group_id = ? ORDER BY joined_at DESC LIMIT 20`).all(targetGroupId)
    : db.prepare(`SELECT * FROM members ORDER BY joined_at DESC LIMIT 30`).all();

  for (const m of memberQuery) {
    const groupName = groupMap[m.group_id] || 'Unknown Group';
    activities.push({
      id: `mem_${m.id}`,
      type: 'MEMBER_JOINED',
      icon: '👤',
      title: `${m.name} joined the group`,
      subtitle: `in ${groupName}`,
      amount: null,
      rawAmount: 0,
      groupId: m.group_id,
      groupName,
      timestamp: m.joined_at,
      date: m.joined_at ? m.joined_at.split('T')[0] : null,
    });
  }

  // 4. Group creations
  const groupQuery = targetGroupId
    ? db.prepare(`SELECT * FROM groups WHERE id = ?`).all(targetGroupId)
    : db.prepare(`SELECT * FROM groups ORDER BY created_at DESC LIMIT 20`).all();

  for (const g of groupQuery) {
    activities.push({
      id: `grp_${g.id}`,
      type: 'GROUP_CREATED',
      icon: '👥',
      title: `Group "${g.name}" created`,
      subtitle: `Ready for offline mesh expense splitting`,
      amount: null,
      rawAmount: 0,
      groupId: g.id,
      groupName: g.name,
      timestamp: g.created_at,
      date: g.created_at ? g.created_at.split('T')[0] : null,
    });
  }

  // Sort all activities in descending order (newest first)
  activities.sort((a, b) => {
    const timeA = new Date(a.timestamp || 0).getTime();
    const timeB = new Date(b.timestamp || 0).getTime();
    return timeB - timeA;
  });

  return activities.slice(0, limit);
}

function addMessage(groupId, senderDeviceId, senderName, text, hlcClock) {
  const id = randomUUID();
  const now = new Date().toISOString();
  const hlc = hlcClock ? hlcClock.tick() : `${Date.now()}-0-${senderDeviceId || 'local'}`;

  db.prepare(
    `INSERT INTO messages (id, group_id, sender_device_id, sender_name, text, timestamp, hlc)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(id, groupId, senderDeviceId, senderName, text, now, hlc);

  return { id, group_id: groupId, sender_device_id: senderDeviceId, sender_name: senderName, text, timestamp: now, hlc };
}

function clearChatLocally(groupId) {
  if (!groupId) return;
  const now = new Date().toISOString();
  db.prepare(`
    INSERT OR REPLACE INTO chat_clear_state (group_id, cleared_at)
    VALUES (?, ?)
  `).run(groupId, now);
  db.prepare(`DELETE FROM messages WHERE group_id = ? AND timestamp <= ?`).run(groupId, now);
}

function isoMinusSeconds(ttlSeconds) {
  return new Date(Date.now() - Math.max(0, Number(ttlSeconds) || 0) * 1000).toISOString();
}

function getChatRetention(groupId) {
  if (!groupId) return 0;
  try {
    const row = db.prepare(`SELECT ttl_seconds FROM chat_retention WHERE group_id = ?`).get(groupId);
    return row ? Math.max(0, Number(row.ttl_seconds) || 0) : 0;
  } catch (_) {
    return 0;
  }
}

function listAllChatRetentions() {
  try {
    return db.prepare(`SELECT group_id, ttl_seconds FROM chat_retention WHERE ttl_seconds > 0`).all();
  } catch (_) {
    return [];
  }
}

function setChatRetention(groupId, ttlSeconds) {
  if (!groupId) return 0;
  const cleanTtl = Math.max(0, Number(ttlSeconds) || 0);
  if (cleanTtl === 0) {
    db.prepare(`DELETE FROM chat_retention WHERE group_id = ?`).run(groupId);
    return 0;
  }
  db.prepare(`INSERT OR REPLACE INTO chat_retention (group_id, ttl_seconds, updated_at) VALUES (?, ?, ?)`)
    .run(groupId, cleanTtl, new Date().toISOString());
  const cutoff = isoMinusSeconds(cleanTtl);
  const res = db.prepare(`DELETE FROM messages WHERE group_id = ? AND timestamp < ?`).run(groupId, cutoff);
  return res.changes || 0;
}

const DEFAULT_CHAT_TTL_SECONDS = 2592000; // 30 days default so DB never fills up

function purgeExpiredMessages() {
  const rows = listAllChatRetentions();
  let deleted = 0;
  for (const r of rows) {
    const cutoff = isoMinusSeconds(r.ttl_seconds);
    const res = db.prepare(`DELETE FROM messages WHERE group_id = ? AND timestamp < ?`).run(r.group_id, cutoff);
    deleted += (res.changes || 0);
  }
  const defaultCutoff = isoMinusSeconds(DEFAULT_CHAT_TTL_SECONDS);
  const defRes = db.prepare(`DELETE FROM messages WHERE timestamp < ?`).run(defaultCutoff);
  deleted += (defRes.changes || 0);
  return deleted;
}

function getChatSummaries() {
  purgeExpiredMessages();
  const activeGroupIds = new Set(db.prepare(`SELECT id FROM groups`).all().map((r) => r.id));
  const clearRows = db.prepare(`SELECT group_id, cleared_at FROM chat_clear_state`).all();
  const clearedMap = new Map(clearRows.map((r) => [r.group_id, r.cleared_at]));
  const rows = db.prepare(`SELECT group_id, timestamp, sender_device_id FROM messages ORDER BY timestamp ASC`).all();
  const out = {};
  for (const r of rows) {
    if (!r.group_id) continue;
    if (!r.group_id.startsWith('dm_') && !activeGroupIds.has(r.group_id)) continue;
    const clearedAt = clearedMap.get(r.group_id);
    if (clearedAt && r.timestamp <= clearedAt) continue;
    if (!out[r.group_id]) {
      out[r.group_id] = { count: 0, lastTimestamp: '', lastSenderId: '', tail: [] };
    }
    out[r.group_id].count++;
    out[r.group_id].lastTimestamp = r.timestamp;
    out[r.group_id].lastSenderId = r.sender_device_id || '';
    out[r.group_id].tail.push([r.timestamp, r.sender_device_id || '']);
    if (out[r.group_id].tail.length > 100) {
      out[r.group_id].tail.shift();
    }
  }
  return out;
}

function listMessages(groupId) {
  const ttl = getChatRetention(groupId);
  if (ttl > 0) {
    const cutoff = isoMinusSeconds(ttl);
    db.prepare(`DELETE FROM messages WHERE group_id = ? AND timestamp < ?`).run(groupId, cutoff);
  }
  const clearState = db.prepare(`SELECT cleared_at FROM chat_clear_state WHERE group_id = ?`).get(groupId);
  if (clearState && clearState.cleared_at) {
    return db.prepare(`SELECT * FROM messages WHERE group_id = ? AND timestamp > ? ORDER BY timestamp ASC`).all(groupId, clearState.cleared_at);
  }
  return db.prepare(`SELECT * FROM messages WHERE group_id = ? ORDER BY timestamp ASC`).all(groupId);
}

function addPendingInvite(groupId, groupName, inviterName, inviterDeviceId) {
  if (!groupId || !String(groupId).trim()) return;
  const existingGroup = db.prepare(`SELECT 1 FROM groups WHERE id = ? LIMIT 1`).get(groupId);
  if (existingGroup) return;
  const now = new Date().toISOString();
  db.prepare(
    `INSERT OR REPLACE INTO group_invites (group_id, group_name, inviter_name, inviter_device_id, received_at, status)
     VALUES (?, ?, ?, ?, ?, 'PENDING')`
  ).run(
    groupId,
    (groupName && String(groupName).trim()) ? String(groupName).trim() : 'Group',
    (inviterName && String(inviterName).trim()) ? String(inviterName).trim() : 'A friend',
    inviterDeviceId || '',
    now
  );
}

function hasInviteRecord(groupId) {
  if (!groupId) return false;
  return Boolean(db.prepare(`SELECT 1 FROM group_invites WHERE group_id = ? LIMIT 1`).get(groupId));
}

function listPendingInvites() {
  return db.prepare(`SELECT group_id as groupId, group_name as groupName, inviter_name as inviterName, inviter_device_id as inviterDeviceId, received_at as receivedAt FROM group_invites WHERE status = 'PENDING' ORDER BY received_at DESC`).all();
}

function dismissInvite(groupId) {
  if (!groupId) return;
  const joined = db.prepare(`SELECT 1 FROM groups WHERE id = ? LIMIT 1`).get(groupId);
  if (joined) {
    db.prepare(`DELETE FROM group_invites WHERE group_id = ?`).run(groupId);
  } else {
    db.prepare(`UPDATE group_invites SET status = 'DISMISSED' WHERE group_id = ?`).run(groupId);
  }
}

function listDmConversationIds() {
  try {
    return db.prepare(`SELECT DISTINCT group_id FROM messages WHERE group_id LIKE 'dm_%'`).all().map((r) => r.group_id);
  } catch (_) {
    return [];
  }
}

function getSyncCheckpoint(groupId, peerKey) {
  try {
    const row = db.prepare(`SELECT last_seen_hlc FROM sync_state WHERE group_id = ? AND peer_device_id = ?`).get(groupId, peerKey);
    return (row && row.last_seen_hlc) ? row.last_seen_hlc : '000000000000000-0000-0000';
  } catch (_) {
    return '000000000000000-0000-0000';
  }
}

function updateSyncCheckpoint(groupId, peerKey, hlc) {
  db.prepare(
    `INSERT INTO sync_state (group_id, peer_device_id, last_seen_hlc)
     VALUES (?, ?, ?)
     ON CONFLICT(group_id, peer_device_id) DO UPDATE SET last_seen_hlc = excluded.last_seen_hlc`
  ).run(groupId, peerKey, hlc);
}

function isEncryptedOrPlaceholder(str) {
  return typeof str === 'string' && (str.startsWith('e2ee:v1:') || str.startsWith('e2ee:v2:') || str === '[Encrypted message]');
}

function mergeExpensesBatch(groupId, incomingList, hlcClock) {
  if (!Array.isArray(incomingList) || incomingList.length === 0) return 0;
  let merged = 0;
  for (const re of incomingList) {
    try {
      const expId = re.id || re._id;
      const incomingHlc = re.updated_hlc || re.hlc || '';
      if (hlcClock && incomingHlc) hlcClock.update(incomingHlc);

      const splitStr = typeof re.split_between === 'string'
        ? re.split_between
        : JSON.stringify(re.split_between || []);
      const isDeleted = re.deleted === 1 || re.deleted === true ? 1 : 0;
      const incomingDesc = re.description || '';

      const existing = db.prepare(`SELECT updated_hlc, description FROM expenses WHERE id = ?`).get(expId);
      if (!existing) {
        db.prepare(
          `INSERT INTO expenses (id, group_id, description, amount, paid_by, split_between, category, date, created_by_device, hlc, deleted, updated_hlc)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          expId,
          groupId,
          incomingDesc,
          Number(re.amount) || 0,
          typeof re.paid_by === 'string' ? re.paid_by : JSON.stringify(re.paid_by),
          splitStr,
          re.category || 'General',
          re.date || new Date().toISOString().split('T')[0],
          re.created_by_device || '',
          re.hlc || incomingHlc,
          isDeleted,
          incomingHlc
        );
        merged++;
      } else {
        const localBad = isEncryptedOrPlaceholder(existing.description);
        const incomingBad = isEncryptedOrPlaceholder(incomingDesc);
        const isNewer = incomingHlc && compareHLC(incomingHlc, existing.updated_hlc) > 0;
        if (isNewer || (localBad && !incomingBad)) {
          const finalDesc = (!incomingBad || localBad) ? incomingDesc : existing.description;
          db.prepare(
            `UPDATE expenses SET description = ?, amount = ?, paid_by = ?, split_between = ?, category = ?, date = ?, deleted = ?, updated_hlc = ?
             WHERE id = ?`
          ).run(
            finalDesc,
            Number(re.amount) || 0,
            typeof re.paid_by === 'string' ? re.paid_by : JSON.stringify(re.paid_by),
            splitStr,
            re.category || 'General',
            re.date || new Date().toISOString().split('T')[0],
            isDeleted,
            isNewer ? incomingHlc : existing.updated_hlc,
            expId
          );
          merged++;
        }
      }
    } catch (_) {}
  }
  return merged;
}

function mergeMessagesBatch(groupId, messagesArr, hlcClock) {
  if (!Array.isArray(messagesArr) || messagesArr.length === 0) return 0;
  const clearRow = db.prepare(`SELECT cleared_at FROM chat_clear_state WHERE group_id = ?`).get(groupId);
  const clearedAt = clearRow ? clearRow.cleared_at : null;
  const ttl = getChatRetention(groupId);
  const retentionCutoff = ttl > 0 ? isoMinusSeconds(ttl) : null;
  let merged = 0;
  for (const m of messagesArr) {
    try {
      const ts = m.timestamp || new Date().toISOString();
      if (hlcClock && m.hlc) hlcClock.update(m.hlc);
      if (clearedAt && ts <= clearedAt) continue;
      if (retentionCutoff && ts < retentionCutoff) continue;

      const exists = db.prepare(`SELECT id, text FROM messages WHERE id = ?`).get(m.id);
      if (!exists) {
        db.prepare(
          `INSERT INTO messages (id, group_id, sender_device_id, sender_name, text, timestamp, hlc)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).run(m.id, groupId, m.sender_device_id, m.sender_name, m.text, ts, m.hlc);
        merged++;
      } else if (isEncryptedOrPlaceholder(exists.text) && !isEncryptedOrPlaceholder(m.text)) {
        db.prepare(`UPDATE messages SET text = ? WHERE id = ?`).run(m.text, m.id);
        merged++;
      }
    } catch (_) {}
  }
  return merged;
}

function upsertCloudPeersBatch(peers) {
  if (!Array.isArray(peers) || peers.length === 0) return 0;
  let count = 0;
  const stmt = db.prepare(
    `INSERT OR REPLACE INTO cloud_peers (device_id, name, is_online, last_seen_at)
     VALUES (?, ?, ?, ?)`
  );
  const txn = db.transaction((items) => {
    for (const p of items) {
      const devId = (p.device_id || '').trim();
      if (!devId) continue;
      const name = (p.device_name || p.name || 'Cloud Peer').trim() || 'Cloud Peer';
      const isOnline = (p.is_online === true || p.is_online === 1) ? 1 : 0;
      const lastSeen = p.last_seen_at || new Date().toISOString();
      stmt.run(devId, name, isOnline, lastSeen);
      count++;
    }
  });
  txn(peers);
  return count;
}

function listCloudPeers() {
  try {
    return db.prepare(`SELECT device_id, name, is_online, last_seen_at FROM cloud_peers ORDER BY last_seen_at DESC`).all();
  } catch (_) {
    return [];
  }
}

function computeNextDueDate(ymd, frequency) {
  const base = ymd ? new Date(`${ymd}T00:00:00Z`) : new Date();
  if (isNaN(base.getTime())) return new Date().toISOString().split('T')[0];
  if (String(frequency).toUpperCase() === 'WEEKLY') {
    base.setUTCDate(base.getUTCDate() + 7);
  } else {
    base.setUTCMonth(base.getUTCMonth() + 1);
  }
  return base.toISOString().split('T')[0];
}

function addRecurringExpense({ groupId, description, amount, paidBy, splitBetween, category = 'General', frequency = 'MONTHLY', firstDueDate }) {
  const id = `rec_${randomUUID()}`;
  const freq = String(frequency).toUpperCase() === 'WEEKLY' ? 'WEEKLY' : 'MONTHLY';
  const start = firstDueDate || new Date().toISOString().split('T')[0];
  const nextDue = computeNextDueDate(start, freq);
  db.prepare(
    `INSERT OR REPLACE INTO recurring_expenses (id, group_id, description, amount, paid_by, split_between, category, frequency, next_due_date, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(id, groupId, description, Number(amount), paidBy, JSON.stringify(splitBetween || []), category || 'General', freq, nextDue, new Date().toISOString());
  return { id, group_id: groupId, description, amount: Number(amount), frequency: freq, next_due_date: nextDue };
}

function listRecurringExpenses(groupId) {
  try {
    return db.prepare(`SELECT * FROM recurring_expenses WHERE group_id = ? ORDER BY next_due_date ASC`).all(groupId).map((r) => ({
      ...r,
      split_between: JSON.parse(r.split_between || '[]'),
    }));
  } catch (_) {
    return [];
  }
}

function deleteRecurringExpense(recId) {
  if (!recId) return;
  db.prepare(`DELETE FROM recurring_expenses WHERE id = ?`).run(recId);
}

function processDueRecurringExpenses(hlcClock, deviceId) {
  const today = new Date().toISOString().split('T')[0];
  let rows = [];
  try {
    rows = db.prepare(`SELECT * FROM recurring_expenses WHERE next_due_date <= ?`).all(today);
  } catch (_) {
    return 0;
  }
  let generated = 0;
  for (const r of rows) {
    const splitBetween = JSON.parse(r.split_between || '[]');
    addExpense(hlcClock, {
      groupId: r.group_id,
      description: r.description,
      amount: r.amount,
      paidBy: r.paid_by,
      splitBetween,
      category: r.category,
      date: r.next_due_date,
      deviceId,
    });
    generated++;
    let nextDue = computeNextDueDate(r.next_due_date, r.frequency);
    let guard = 0;
    while (nextDue <= today && guard < 12) {
      nextDue = computeNextDueDate(nextDue, r.frequency);
      guard++;
    }
    db.prepare(`UPDATE recurring_expenses SET next_due_date = ? WHERE id = ?`).run(nextDue, r.id);
  }
  return generated;
}

function exportFullBackupJson(deviceId) {
  const retentionObj = {};
  for (const r of listAllChatRetentions()) {
    retentionObj[r.group_id] = r.ttl_seconds;
  }
  let archivedGroups = [];
  let groupMetaList = [];
  try {
    archivedGroups = db.prepare(`SELECT group_id FROM group_archives`).all().map((r) => r.group_id);
  } catch (_) {}
  try {
    groupMetaList = db.prepare(`SELECT group_id, group_type, icon, trip_start, trip_end FROM group_meta`).all();
  } catch (_) {}

  return {
    app: 'SettleMint',
    version: 2,
    exported_at: new Date().toISOString(),
    device_id: deviceId,
    groups: db.prepare(`SELECT * FROM groups`).all(),
    members: db.prepare(`SELECT * FROM members`).all(),
    expenses: db.prepare(`SELECT * FROM expenses`).all().map((e) => ({ ...e, deleted: e.deleted === 1 })),
    messages: db.prepare(`SELECT * FROM messages`).all(),
    chat_retention: retentionObj,
    archived_groups: archivedGroups,
    group_meta: groupMetaList,
  };
}

function importFullBackupJson(hlcClock, backup) {
  const data = typeof backup === 'string' ? JSON.parse(backup) : backup;
  if (!data || typeof data !== 'object') throw new Error('Invalid backup payload');

  let groupsCount = 0;
  let expensesMerged = 0;
  let messagesMerged = 0;

  for (const g of (data.groups || [])) {
    updateGroupInfo(g.id, g.name, g.created_by, g.created_at, g.updated_hlc || '');
    groupsCount++;
  }
  for (const m of (data.members || [])) {
    upsertMember(m.id, m.group_id, m.name, m.device_id, m.joined_at);
  }
  const expByG = new Map();
  for (const e of (data.expenses || [])) {
    if (!expByG.has(e.group_id)) expByG.set(e.group_id, []);
    expByG.get(e.group_id).push(e);
  }
  for (const [gid, list] of expByG.entries()) {
    expensesMerged += mergeExpensesBatch(gid, list, hlcClock);
  }
  if (data.chat_retention && typeof data.chat_retention === 'object') {
    for (const [gid, ttl] of Object.entries(data.chat_retention)) {
      setChatRetention(gid, Number(ttl) || 0);
    }
  }
  const msgByG = new Map();
  for (const m of (data.messages || [])) {
    if (!msgByG.has(m.group_id)) msgByG.set(m.group_id, []);
    msgByG.get(m.group_id).push(m);
  }
  for (const [gid, list] of msgByG.entries()) {
    messagesMerged += mergeMessagesBatch(gid, list, hlcClock);
  }
  for (const agid of (data.archived_groups || [])) {
    setGroupArchived(agid, true);
  }
  for (const mo of (data.group_meta || [])) {
    if (mo && mo.group_id) {
      setGroupMeta(mo.group_id, mo.group_type || 'other', mo.icon || '', mo.trip_start || '', mo.trip_end || '');
    }
  }
  return { success: true, groups: groupsCount, expenses: expensesMerged, messages: messagesMerged };
}

module.exports = {
  createGroup,
  renameGroup,
  deleteGroup,
  setGroupArchived,
  setGroupMeta,
  upsertGroupMetaFromRemote,
  getGroupMeta,
  joinGroupStub,
  updateGroupInfo,
  addMember,
  upsertMember,
  isMemberRemoved,
  clearMemberRemoval,
  listFormerMembers,
  removeMemberFromGroup,
  applyRemoteMemberRemoval,
  leaveGroup,
  markGroupLeftLocally,
  updateMemberNameForDevice,
  claimMemberSlot,
  getOrCreateMember,
  getGroup,
  listGroups,
  listMembers,
  addExpense,
  updateExpense,
  deleteExpense,
  settleDebt,
  listExpenses,
  computeBalances,
  computePairwiseDebts,
  simplifyDebts,
  importSplitwiseCsv,
  exportSplitwiseCsv,
  getActivityFeed,
  addMessage,
  listMessages,
  listDmConversationIds,
  clearChatLocally,
  isoMinusSeconds,
  getChatRetention,
  listAllChatRetentions,
  setChatRetention,
  purgeExpiredMessages,
  getChatSummaries,
  addRecurringExpense,
  listRecurringExpenses,
  deleteRecurringExpense,
  processDueRecurringExpenses,
  exportFullBackupJson,
  importFullBackupJson,
  getSyncCheckpoint,
  updateSyncCheckpoint,
  mergeExpensesBatch,
  mergeMessagesBatch,
  addPendingInvite,
  hasInviteRecord,
  listPendingInvites,
  dismissInvite,
  upsertCloudPeersBatch,
  listCloudPeers,
};
