/**
 * app.js — Unified Client Application for Splitwise P2P.
 * Supports:
 *  - Indian Rupees (INR / ₹) currency formatting across all views
 *  - Official Splitwise CSV Import (e.g. export.csv) & Export
 *  - Category management (Groceries, Dining out, Rent, Cleaning, General, etc.)
 *  - Date-based expense tracking & real-time search/filters
 *  - 1-Tap Google Code Scanner & QR Code Generator
 *  - Offline Mesh Sync via Google Quick Share (Nearby Connections) & Local Wi-Fi
 *  - UPI 1-Tap settlement links (GPay, PhonePe, Paytm)
 *  - Dual Native Android APK + PWA Web mode
 */

// State
const state = {
  activeView: 'view-groups',
  activeGroupId: null,
  activeDetailTab: 'expenses',
  activeChatConversationId: null,
  activeChatConversationType: null, // 'GROUP' or 'DIRECT'
  activeChatPeerName: null,
  info: null,
  groups: [],
  currentGroupData: null,
  ws: null,
  wsConnected: false,
  deferredInstallPrompt: null,
  pendingSettlement: null,
  editingExpenseId: null,
  categoryFilter: 'ALL',
  searchQuery: '',
  splitMode: 'EQUAL', // 'EQUAL', 'CUSTOM', 'PERCENT', 'SHARES'
  payerMode: 'SINGLE', // 'SINGLE' or 'MULTI'
  homeGroupFilter: 'ACTIVE', // 'ACTIVE' or 'ARCHIVED'
  homeBalanceFilter: localStorage.getItem('settlemint_home_balance_filter') || 'ALL', // 'ALL', 'OUTSTANDING', 'YOU_OWE', 'OWED_TO_YOU'
  chatSummaries: {},
  activeChatRetention: 0,
  activeActivityGroupFilter: 'ALL',
  latestUpdateData: null,
  cloudConfig: null,
  supabaseRealtimeWs: null,
  supabaseRealtimeHeartbeat: null,
  supabaseRealtimeKey: null,
  simplifyDebts: localStorage.getItem('settlemint_simplify_debts') === 'true',
  expandedMemberIds: new Set(),
  expandedBreakdownKeys: new Set(),
  totalPeriodMode: 'MONTH', // 'MONTH' or 'ALL'
  totalSelectedYearMonth: '',
  totalPickerYear: new Date().getFullYear(),
};

const CATEGORY_ICONS = {
  'Swiggy / Zomato': '🛵',
  'Zepto / Blinkit': '⚡',
  'Groceries': '🛒',
  'Dining out': '🍽️',
  'Drinks / Chai': '☕',
  'Rent': '🏠',
  'Bills': '💡',
  'Wi-Fi': '📶',
  'Maid / Cook': '👩‍🍳',
  'Household': '🧻',
  'Cab / Auto': '🚕',
  'Fuel': '⛽',
  'Stay / Hotel': '🏨',
  'Travel': '✈️',
  'Shopping': '🛍️',
  'Entertainment': '🎬',
  'Medical': '🏥',
  'Payment': '🤝',
  'General': '🧾',
  // Legacy category icon mappings so older saved expenses still look clean
  'Drinks / Coffee': '☕',
  'Electricity': '⚡',
  'Water': '💧',
  'Gas': '🔥',
  'Internet / Wi-Fi': '📶',
  'Utilities': '💡',
  'Household supplies': '🧻',
  'Cleaning': '🧹',
  'Maintenance / Repair': '🔧',
  'Subscriptions': '📱',
  'Transportation': '🚕',
  'Hotel / Stay': '🏨',
  'Flights / Train': '✈️',
  'Gifts': '🎁',
};

// DOM Elements
const el = {
  brandHome: document.getElementById('brand-home'),
  statusPill: document.getElementById('status-pill'),
  statusDot: document.getElementById('status-dot'),
  statusText: document.getElementById('status-text'),
  installBanner: document.getElementById('install-banner'),
  btnInstallPwa: document.getElementById('btn-install-pwa'),
  btnCertHeader: document.getElementById('btn-cert-header'),
  btnHeaderScanQr: document.getElementById('btn-header-scan-qr'),
  btnHeaderUpdate: document.getElementById('btn-header-update'),

  // First-Time Registration & Profile
  modalWelcomeRegister: document.getElementById('modal-welcome-register'),
  formWelcomeRegister: document.getElementById('form-welcome-register'),
  inputWelcomeName: document.getElementById('input-welcome-name'),

  profileCardAvatar: document.getElementById('profile-card-avatar'),
  profileCardName: document.getElementById('profile-card-name'),
  profileCardDevId: document.getElementById('profile-card-dev-id'),
  btnEditProfileNetwork: document.getElementById('btn-edit-profile-network'),

  modalProfile: document.getElementById('modal-profile'),
  formProfileName: document.getElementById('form-profile-name'),
  inputProfileName: document.getElementById('input-profile-name'),
  profileModalAvatar: document.getElementById('profile-modal-avatar'),

  // CSV
  csvUploadTrigger: document.getElementById('csv-upload-trigger'),
  csvFileStatus: document.getElementById('csv-file-status'),

  // Views
  viewGroups: document.getElementById('view-groups'),
  viewActivity: document.getElementById('view-activity'),
  viewGroupDetail: document.getElementById('view-group-detail'),
  viewMenu: document.getElementById('view-menu'),
  viewNetwork: document.getElementById('view-network'),
  viewCert: document.getElementById('view-cert'),
  viewMongo: document.getElementById('view-mongo'),
  viewUpdates: document.getElementById('view-updates'),
  btnEditProfileMenu: document.getElementById('btn-edit-profile-menu'),
  btnSyncNowMenu: document.getElementById('btn-sync-now-menu'),

  // Cloud Sync (Supabase) Addon Elements
  mongoStatusBadge: document.getElementById('mongo-status-badge'),
  cloudRealtimeBadge: document.getElementById('cloud-realtime-badge'),
  modeBtnLocal: document.getElementById('mode-btn-local'),
  modeBtnMongo: document.getElementById('mode-btn-mongo'),
  cloudConnectedSummary: document.getElementById('cloud-connected-summary'),
  cloudConnectedHeading: document.getElementById('cloud-connected-heading'),
  cloudConnectedProject: document.getElementById('cloud-connected-project'),
  btnEditCloud: document.getElementById('btn-edit-cloud'),
  btnShowCloudQr: document.getElementById('btn-show-cloud-qr'),
  btnDisableCloudSummary: document.getElementById('btn-disable-cloud-summary'),
  formMongoAddon: document.getElementById('form-mongo-addon'),
  btnScanCloudQr: document.getElementById('btn-scan-cloud-qr'),
  supabaseUrl: document.getElementById('supabase-url'),
  supabaseAnonKey: document.getElementById('supabase-anon-key'),
  btnSaveMongo: document.getElementById('btn-save-mongo'),
  btnCancelEditCloud: document.getElementById('btn-cancel-edit-cloud'),
  btnDisableMongo: document.getElementById('btn-disable-mongo'),
  mongoSyncInfo: document.getElementById('mongo-sync-info'),
  mongoLastSyncTime: document.getElementById('mongo-last-sync-time'),
  btnSyncMongoNow: document.getElementById('btn-sync-mongo-now'),
  btnCopyCloudConfig: document.getElementById('btn-copy-cloud-config'),
  modalCloudQrDisplay: document.getElementById('modal-cloud-qr-display'),
  modalCloudQrSubtext: document.getElementById('modal-cloud-qr-subtext'),
  btnModalCopyCloudLink: document.getElementById('btn-modal-copy-cloud-link'),

  // Activity Feed
  activityListContainer: document.getElementById('activity-list-container'),
  activityGroupFilterChips: document.getElementById('activity-group-filter-chips'),
  activityBadge: document.getElementById('activity-badge'),

  // Updates & GitHub
  modalUpdateAvailable: document.getElementById('modal-update-available'),
  updateModalTitle: document.getElementById('update-modal-title'),
  updateModalDesc: document.getElementById('update-modal-desc'),
  updateCommitMessage: document.getElementById('update-commit-message'),
  updateCommitMeta: document.getElementById('update-commit-meta'),
  btnPerformUpdate: document.getElementById('btn-perform-update'),
  appVersionLabel: document.getElementById('app-version-label'),
  updateStatusText: document.getElementById('update-status-text'),

  // Hero
  heroBalance: document.getElementById('hero-balance'),
  heroOwed: document.getElementById('hero-owed'),
  heroOwe: document.getElementById('hero-owe'),

  // Groups
  groupListContainer: document.getElementById('group-list-container'),
  btnCreateGroupModal: document.getElementById('btn-create-group-modal'),
  btnCreateFirstGroup: document.getElementById('btn-create-first-group'),
  btnJoinGroupModal: document.getElementById('btn-join-group-modal'),
  btnImportCsvHome: document.getElementById('btn-import-csv-home'),
  btnBackToGroups: document.getElementById('btn-back-to-groups'),

  // Group Detail
  detailGroupName: document.getElementById('detail-group-name'),
  detailGroupId: document.getElementById('detail-group-id'),
  detailGroupMeta: document.getElementById('detail-group-meta'),
  detailGroupBalance: document.getElementById('detail-group-balance'),
  btnRenameGroup: document.getElementById('btn-rename-group'),
  btnSheetRename: document.getElementById('btn-sheet-rename'),
  modalRenameGroup: document.getElementById('modal-rename-group'),
  formRenameGroup: document.getElementById('form-rename-group'),
  inputRenameGroupName: document.getElementById('input-rename-group-name'),
  btnShowGroupQr: document.getElementById('btn-show-group-qr'),
  btnImportCsvDetail: document.getElementById('btn-import-csv-detail'),
  btnExportCsv: document.getElementById('btn-export-csv'),
  btnLeaveGroup: document.getElementById('btn-leave-group'),
  btnMembersLeaveGroup: document.getElementById('btn-members-leave-group'),
  btnDeleteGroup: document.getElementById('btn-delete-group'),

  tabContentExpenses: document.getElementById('tab-content-expenses'),
  tabContentBalances: document.getElementById('tab-content-balances'),
  tabContentMembers: document.getElementById('tab-content-members'),
  tabContentTotal: document.getElementById('tab-content-total'),
  totalTabContainer: document.getElementById('total-tab-container'),
  groupNearbyInviteList: document.getElementById('group-nearby-invite-list'),
  pendingInvitesContainer: document.getElementById('pending-invites-container'),
  createGroupNearbyList: document.getElementById('create-group-nearby-list'),
  expensesListContainer: document.getElementById('expenses-list-container'),
  settlementsListContainer: document.getElementById('settlements-list-container'),
  balancesListContainer: document.getElementById('balances-list-container'),
  membersListContainer: document.getElementById('members-list-container'),
  groupQrContainer: document.getElementById('group-qr-container'),
  btnCopyGroupId: document.getElementById('btn-copy-group-id'),
  fabAddExpense: document.getElementById('fab-add-expense'),

  // Filters
  expenseSearchInput: document.getElementById('expense-search-input'),
  categoryFilterChips: document.getElementById('category-filter-chips'),

  // Network
  netDeviceId: document.getElementById('net-device-id'),
  netDeviceName: document.getElementById('net-device-name'),
  netLocalIp: document.getElementById('net-local-ip'),
  peersListContainer: document.getElementById('peers-list-container'),
  btnManualPeerModal: document.getElementById('btn-manual-peer-modal'),

  // Modals
  modalAddExpense: document.getElementById('modal-add-expense'),
  formAddExpense: document.getElementById('form-add-expense'),
  modalExpenseTitle: document.getElementById('modal-expense-title'),
  btnSubmitExpense: document.getElementById('btn-submit-expense'),
  expDesc: document.getElementById('exp-desc'),
  expAmount: document.getElementById('exp-amount'),
  expDate: document.getElementById('exp-date'),
  expCategory: document.getElementById('exp-category'),
  expPaidByLabel: document.getElementById('exp-paid-by-label'),
  expPaidBy: document.getElementById('exp-paid-by'),
  btnPayerSingle: document.getElementById('btn-payer-single'),
  btnPayerMulti: document.getElementById('btn-payer-multi'),
  singlePayerContainer: document.getElementById('single-payer-container'),
  multiPayerContainer: document.getElementById('multi-payer-container'),
  multiPayerInputs: document.getElementById('multi-payer-inputs'),
  payerMathTotal: document.getElementById('payer-math-total'),
  payerMathAllocated: document.getElementById('payer-math-allocated'),
  payerMathRemaining: document.getElementById('payer-math-remaining'),
  btnAutoFillPayerRemaining: document.getElementById('btn-auto-fill-payer-remaining'),
  btnResetEqualPayers: document.getElementById('btn-reset-equal-payers'),
  groupSplitMethod: document.getElementById('group-split-method'),
  expSplitCheckboxes: document.getElementById('exp-split-checkboxes'),
  expCustomSplitContainer: document.getElementById('exp-custom-split-container'),
  expCustomSplitInputs: document.getElementById('exp-custom-split-inputs'),
  btnSplitEqual: document.getElementById('btn-split-equal'),
  btnSplitCustom: document.getElementById('btn-split-custom'),
  btnSplitPercent: document.getElementById('btn-split-percent'),
  btnSplitShares: document.getElementById('btn-split-shares'),
  expRecurringFrequency: document.getElementById('exp-recurring-frequency'),
  btnExportFullBackup: document.getElementById('btn-export-full-backup'),
  backupFileInput: document.getElementById('backup-file-input'),

  // Split Math Bar
  splitMathBar: document.getElementById('split-math-bar'),
  mathTotal: document.getElementById('math-total'),
  mathAllocated: document.getElementById('math-allocated'),
  mathRemaining: document.getElementById('math-remaining'),
  btnAutoSplitRemaining: document.getElementById('btn-auto-split-remaining'),
  btnResetEqualShares: document.getElementById('btn-reset-equal-shares'),

  modalCreateGroup: document.getElementById('modal-create-group'),
  formCreateGroup: document.getElementById('form-create-group'),
  createGroupName: document.getElementById('create-group-name'),
  createYourName: document.getElementById('create-your-name'),
  createGuestNameInput: document.getElementById('create-guest-name-input'),
  btnAddCreateGuest: document.getElementById('btn-add-create-guest'),
  createGroupGuestList: document.getElementById('create-group-guest-list'),

  modalJoinGroup: document.getElementById('modal-join-group'),
  formJoinGroup: document.getElementById('form-join-group'),
  joinGroupId: document.getElementById('join-group-id'),
  joinYourName: document.getElementById('join-your-name'),
  btnScanQrJoin: document.getElementById('btn-scan-qr-join'),
  btnPreviewRemoteGroup: document.getElementById('btn-preview-remote-group'),
  joinRemotePreview: document.getElementById('join-remote-preview'),
  joinPreviewGroupName: document.getElementById('join-preview-group-name'),
  joinPreviewMeta: document.getElementById('join-preview-meta'),
  joinClaimMemberWrap: document.getElementById('join-claim-member-wrap'),
  joinClaimMemberSelect: document.getElementById('join-claim-member-select'),

  modalImportCsv: document.getElementById('modal-import-csv'),
  btnQuickImportDownloads: document.getElementById('btn-quick-import-downloads'),
  csvFileInput: document.getElementById('csv-file-input'),
  csvGroupName: document.getElementById('csv-group-name'),
  btnRunCsvImport: document.getElementById('btn-run-csv-import'),

  modalGroupQr: document.getElementById('modal-group-qr'),
  modalQrDisplay: document.getElementById('modal-qr-display'),
  modalQrSubtext: document.getElementById('modal-qr-subtext'),
  btnModalCopyInviteLink: document.getElementById('btn-modal-copy-invite-link'),
  btnModalCopyGid: document.getElementById('btn-modal-copy-gid'),

  modalManualPeer: document.getElementById('modal-manual-peer'),
  formManualPeer: document.getElementById('form-manual-peer'),
  peerHost: document.getElementById('peer-host'),
  peerPort: document.getElementById('peer-port'),

  modalSettleUp: document.getElementById('modal-settle-up'),
  settleSummaryText: document.getElementById('settle-summary-text'),
  settleOwedHint: document.getElementById('settle-owed-hint'),
  inputSettleAmount: document.getElementById('input-settle-amount'),
  btnConfirmSettle: document.getElementById('btn-confirm-settle'),
  btnToggleSimplifyDebts: document.getElementById('btn-toggle-simplify-debts'),
  settlementsModeTitle: document.getElementById('settlements-mode-title'),
  settlementsModeSubtitle: document.getElementById('settlements-mode-subtitle'),
  expExcludedHighlight: document.getElementById('exp-excluded-highlight'),

  toast: document.getElementById('toast'),
};

// -------------------------------------------------------------
// 1. Currency & Utility Helpers (INR / ₹) — cached Intl formatters
// -------------------------------------------------------------
const INR_MONEY_FMT = new Intl.NumberFormat('en-IN', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const IN_DATE_FMT = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
});
const IN_MONTH_YEAR_FMT = new Intl.DateTimeFormat('en-IN', {
  month: 'long',
  year: 'numeric',
});
const TIME_SHORT_FMT = new Intl.DateTimeFormat([], {
  hour: '2-digit',
  minute: '2-digit',
});
const _formattedDateCache = new Map();

function formatMoney(amount) {
  const val = typeof amount === 'string' ? parseFloat(amount) : amount;
  const isNegative = typeof val === 'number' && val < -0.005;
  const num = Math.abs(val || 0);
  return `${isNegative ? '-' : ''}₹${INR_MONEY_FMT.format(num)}`;
}

function formatDate(dateStr) {
  if (!dateStr) return '';
  const key = String(dateStr);
  const cached = _formattedDateCache.get(key);
  if (cached !== undefined) return cached;
  let out = key;
  try {
    if (/^\d{4}-\d{2}-\d{2}$/.test(key)) {
      const [year, month, day] = key.split('-').map(Number);
      out = IN_DATE_FMT.format(new Date(year, month - 1, day));
    } else {
      const d = new Date(key);
      if (!isNaN(d.getTime())) {
        out = IN_DATE_FMT.format(d);
      }
    }
  } catch (_) {}
  if (_formattedDateCache.size > 500) _formattedDateCache.clear();
  _formattedDateCache.set(key, out);
  return out;
}

function escapeHtml(text) {
  if (text === null || text === undefined) return '';
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

let _toastHideTimer = null;
function showToast(msg) {
  if (!el.toast) return;
  el.toast.textContent = msg;
  el.toast.classList.add('show');
  if (_toastHideTimer) clearTimeout(_toastHideTimer);
  _toastHideTimer = setTimeout(() => {
    _toastHideTimer = null;
    if (el.toast) el.toast.classList.remove('show');
  }, 3000);
}

// -------------------------------------------------------------
// 2. IndexedDB Offline Cache
// -------------------------------------------------------------
const IDB_NAME = 'SplitwiseP2P_DB';
const IDB_VERSION = 1;

function openIDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, IDB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains('groups')) db.createObjectStore('groups', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('groupData')) db.createObjectStore('groupData', { keyPath: 'groupId' });
      if (!db.objectStoreNames.contains('info')) db.createObjectStore('info', { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbSave(storeName, item) {
  try {
    const db = await openIDB();
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).put(item);
  } catch (_) {}
}

async function idbGet(storeName, key) {
  try {
    const db = await openIDB();
    return new Promise((resolve) => {
      const tx = db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    });
  } catch (_) {
    return null;
  }
}

// -------------------------------------------------------------
// 3. Modals & View Switching
// -------------------------------------------------------------

function safeOn(element, event, handler) {
  if (element) {
    element.addEventListener(event, handler);
  }
}

function triggerHaptic() {
  try {
    if (isNativeApp && window.AndroidBridge && typeof window.AndroidBridge.triggerHaptic === 'function') {
      window.AndroidBridge.triggerHaptic();
    } else if (navigator.vibrate) {
      navigator.vibrate(12);
    }
  } catch (_) {}
}

function openModal(modalId) {
  const curName = (state.info && state.info.deviceName) || localStorage.getItem('splitwise_p2p_registered_name') || '';
  if (modalId === 'modal-create-group') {
    populateCreateGroupNearbyPeers();
    if (typeof resetCreateGroupGuests === 'function') resetCreateGroupGuests();
    if (typeof resetGroupCustomizer === 'function') resetGroupCustomizer('create');
    if (el.createYourName && curName) el.createYourName.value = curName;
  } else if (modalId === 'modal-join-group') {
    if (el.joinYourName && curName) el.joinYourName.value = curName;
  } else if (modalId === 'modal-profile') {
    if (el.inputProfileName) el.inputProfileName.value = curName;
  } else if (modalId === 'modal-group-qr') {
    if (state.currentGroupData && state.currentGroupData.group) {
      renderGroupQrCode(state.currentGroupData.group);
    }
  }
  const m = document.getElementById(modalId);
  if (m) {
    m.scrollTop = 0;
    const mc = m.querySelector('.modal-content');
    if (mc) mc.scrollTop = 0;
    m.classList.add('open');
    document.body.classList.add('modal-open');
    if (mc) {
      requestAnimationFrame(() => {
        mc.scrollTop = 0;
      });
    }
    if (!isNativeApp) {
      try {
        history.pushState({ modal: modalId }, '', '');
      } catch (_) {}
    }
  }
}

function resetModalScrollAndFocus(m) {
  if (!m) return;
  try {
    if (document.activeElement && m.contains(document.activeElement)) {
      document.activeElement.blur();
    }
  } catch (_) {}
  m.scrollTop = 0;
  const mc = m.querySelector('.modal-content');
  if (mc) mc.scrollTop = 0;
}

function closeModal(modalId) {
  const m = document.getElementById(modalId);
  if (m) {
    resetModalScrollAndFocus(m);
    m.classList.remove('open');
  }
  if (!document.querySelector('.modal-overlay.open')) {
    document.body.classList.remove('modal-open');
  }
}

function handleAndroidBack() {
  // 1. If any modal is open, close only the top-most modal (respects nested pickers!)
  const openModals = document.querySelectorAll('.modal-overlay.open');
  if (openModals && openModals.length > 0) {
    const catPicker = document.getElementById('modal-category-picker');
    const topModal = (catPicker && catPicker.classList.contains('open'))
      ? catPicker
      : openModals[openModals.length - 1];
    resetModalScrollAndFocus(topModal);
    topModal.classList.remove('open');
    if (!document.querySelector('.modal-overlay.open')) {
      document.body.classList.remove('modal-open');
    }
    return 'handled';
  }

  // 2. If in group detail view, navigate back to groups list!
  if (state.activeView === 'view-group-detail') {
    switchView('view-groups', true);
    return 'handled';
  }

  // 3. If in any other secondary tab, navigate back to groups list!
  if (state.activeView !== 'view-groups') {
    switchView('view-groups', true);
    return 'handled';
  }

  // 4. On root view with no modal open -> return 'unhandled' so native handles 2-tap exit
  return 'unhandled';
}

window.handleAndroidBack = handleAndroidBack;

window.addEventListener('popstate', () => {
  handleAndroidBack();
});

window.openModal = openModal;
window.closeModal = closeModal;
window.switchView = switchView;

document.querySelectorAll('[data-close]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const modalId = btn.getAttribute('data-close');
    if (modalId) closeModal(modalId);
  });
});

window.addEventListener('click', (e) => {
  if (e.target.classList.contains('modal-overlay')) {
    resetModalScrollAndFocus(e.target);
    e.target.classList.remove('open');
    if (!document.querySelector('.modal-overlay.open')) {
      document.body.classList.remove('modal-open');
    }
  }
});

function updateFabVisibility() {
  if (!el.fabAddExpense) return;
  if (state.activeView === 'view-group-detail' && (!state.activeDetailTab || state.activeDetailTab === 'expenses')) {
    el.fabAddExpense.style.display = 'flex';
  } else {
    el.fabAddExpense.style.display = 'none';
  }
}
window.updateFabVisibility = updateFabVisibility;

const _cachedMenuTabBtns = Array.from(document.querySelectorAll('.menu-tab-btn'));
const _cachedBottomNavItems = Array.from(document.querySelectorAll('.bottom-nav .nav-item'));
const _cachedRootViewEls = {
  'view-groups': document.getElementById('view-groups'),
  'view-chat': document.getElementById('view-chat'),
  'view-activity': document.getElementById('view-activity'),
  'view-group-detail': document.getElementById('view-group-detail'),
  'view-menu': document.getElementById('view-menu'),
};
const _cachedMenuPaneEls = {
  'tab-mesh': document.getElementById('view-network'),
  'tab-mongo': document.getElementById('view-mongo'),
  'tab-install': document.getElementById('view-cert'),
  'tab-updates': document.getElementById('view-updates'),
};

function switchMenuSubTab(subTabId) {
  state.activeMenuSubTab = subTabId;

  for (let i = 0; i < _cachedMenuTabBtns.length; i++) {
    const btn = _cachedMenuTabBtns[i];
    btn.classList.toggle('active', btn.getAttribute('data-subtab') === subTabId);
  }

  for (const [tab, pane] of Object.entries(_cachedMenuPaneEls)) {
    if (pane) pane.style.display = tab === subTabId ? 'block' : 'none';
  }

  if (subTabId === 'tab-mongo') loadMongoStatus();
  if (subTabId === 'tab-updates') checkForUpdates(false);
  if (subTabId === 'tab-install') {
    const pwaBtn = document.getElementById('btn-install-pwa-menu');
    if (pwaBtn) {
      pwaBtn.style.display = (!isNativeApp && state.deferredInstallPrompt) ? 'block' : 'none';
    }
  }
  if (subTabId === 'tab-mesh') {
    renderInfo();
    loadInfo();
  }
}
window.switchMenuSubTab = switchMenuSubTab;

function triggerManualSync() {
  if (isNativeApp && window.AndroidBridge && typeof window.AndroidBridge.syncNow === 'function') {
    window.AndroidBridge.syncNow();
    showToast('🔄 Syncing nearby & cloud peers...');
  } else {
    showToast('🔄 Refreshing data...');
  }
  refreshData();
  if (state.activeGroupId) {
    loadGroupDetail(state.activeGroupId, false);
  }
  if (state.activeChatConversationId) {
    loadMessages(state.activeChatConversationId);
  }
}
window.triggerManualSync = triggerManualSync;

let chatLivePollTimer = null;
let chatLiveTickCount = 0;

function startChatLivePolling() {
  stopChatLivePolling();
  chatLiveTickCount = 0;
  const pollMs = isNativeApp ? 12000 : 2500;
  chatLivePollTimer = setInterval(() => {
    chatLiveTickCount++;
    if (state.activeView === 'view-chat' && state.activeChatConversationId) {
      loadMessages(state.activeChatConversationId);
    }
    if (chatLiveTickCount % 6 === 0) {
      refreshUnreadBadges();
    }
  }, pollMs);
}

function stopChatLivePolling() {
  if (chatLivePollTimer) {
    clearInterval(chatLivePollTimer);
    chatLivePollTimer = null;
  }
}

function switchView(viewId, isBack = false) {
  let targetSubTab = null;
  if (viewId === 'view-network') {
    viewId = 'view-menu';
    targetSubTab = 'tab-mesh';
  } else if (viewId === 'view-mongo') {
    viewId = 'view-menu';
    targetSubTab = 'tab-mongo';
  } else if (viewId === 'view-cert') {
    viewId = 'view-menu';
    targetSubTab = 'tab-install';
  } else if (viewId === 'view-updates') {
    viewId = 'view-menu';
    targetSubTab = 'tab-updates';
  }

  state.activeView = viewId;
  const isChat = viewId === 'view-chat';
  document.body.classList.toggle('view-chat-active', isChat);
  document.documentElement.classList.toggle('view-chat-active', isChat);

  const rootViews = ['view-groups', 'view-chat', 'view-activity', 'view-group-detail', 'view-menu'];
  for (let i = 0; i < rootViews.length; i++) {
    const v = rootViews[i];
    const elem = _cachedRootViewEls[v];
    if (!elem) continue;
    if (v === viewId) {
      elem.style.display = v === 'view-chat' ? 'flex' : 'block';
      if (v !== 'view-chat') {
        elem.classList.remove('view-enter');
        requestAnimationFrame(() => {
          if (state.activeView === v) elem.classList.add('view-enter');
        });
      }
    } else {
      elem.style.display = 'none';
    }
  }

  if (viewId === 'view-menu') {
    if (targetSubTab) {
      switchMenuSubTab(targetSubTab);
    } else if (!state.activeMenuSubTab) {
      switchMenuSubTab('tab-mesh');
    }
  }

  if (!isBack && !isNativeApp) {
    try {
      history.pushState({ view: viewId }, '', '');
    } catch (_) {}
  }

  if (viewId === 'view-chat') {
    initChatView();
    startChatLivePolling();
  } else {
    stopChatLivePolling();
  }

  if (viewId === 'view-groups' && state.homeDirty) {
    state.homeDirty = false;
    refreshData();
  }

  if (viewId === 'view-activity') {
    loadActivityFeed();
  }

  updateFabVisibility();

  for (let i = 0; i < _cachedBottomNavItems.length; i++) {
    const item = _cachedBottomNavItems[i];
    const itemTarget = item.getAttribute('data-view');
    item.classList.toggle('active', itemTarget === viewId);
  }

  if (viewId !== 'view-chat') {
    window.scrollTo(0, 0);
  }
}

// -------------------------------------------------------------
// 4. API Requests (Dual Native APK + Web/PWA)
// -------------------------------------------------------------
const isNativeApp = typeof window.AndroidBridge !== 'undefined';

if (isNativeApp) {
  let pendingSyncFlags = { data: false, cloud: false, peer: false };
  let syncFlushTimer = null;

  function flushNativeSyncUpdates() {
    syncFlushTimer = null;
    const flags = { ...pendingSyncFlags };
    pendingSyncFlags = { data: false, cloud: false, peer: false };

    if (flags.cloud) {
      loadMongoStatus();
    }
    if (flags.data) {
      const inDetail = state.activeGroupId && state.activeView === 'view-group-detail';
      const inChat = state.activeChatConversationId && state.activeView === 'view-chat';
      if (inDetail || inChat) {
        state.homeDirty = true;
        if (inDetail) {
          loadGroupDetail(state.activeGroupId, false);
        }
        if (inChat) {
          loadMessages(state.activeChatConversationId);
          renderChatConversationChips(state.activeChatConversationId, false);
          refreshUnreadBadges();
        }
      } else {
        state.homeDirty = false;
        refreshData();
        if (state.activeView === 'view-activity') {
          loadActivityFeed();
        }
      }
    } else if (flags.peer || flags.cloud) {
      loadInfo();
      if (state.activeView === 'view-chat') {
        renderChatConversationChips(state.activeChatConversationId, false);
      }
    }
  }

  window.onSyncUpdate = function(eventType) {
    if (eventType === 'DATA_MERGED') pendingSyncFlags.data = true;
    else if (eventType === 'CLOUD_STATUS_CHANGED') pendingSyncFlags.cloud = true;
    else if (eventType && eventType.includes('PEER')) pendingSyncFlags.peer = true;
    else pendingSyncFlags.data = true;

    if (!syncFlushTimer) {
      syncFlushTimer = setTimeout(flushNativeSyncUpdates, 150);
    }
  };

  window.onGroupJoinedViaQr = async function(groupId) {
    showToast('Group joined via QR! Syncing...');
    await loadMongoStatus();
    await refreshData();
    openGroupDetail(groupId);
  };

  window.onCloudConfigJoinedViaQr = async function(success, errMsg) {
    if (success) {
      isEditingCloudConfig = false;
      closeModal('modal-cloud-qr');
      closeModal('modal-join-group');
      showToast('☁️ Cloud Sync connected via QR!');
      await loadMongoStatus();
      await refreshData();
    } else {
      alert('Could not connect Cloud Sync from QR:\n' + (errMsg || 'Check URL, Anon Key, and ensure supabase_schema.sql was executed.'));
      await loadMongoStatus();
    }
  };

  window.openFromNotification = async function(convId, convType) {
    if (!convId) return;
    await refreshData();
    if (convType === 'DIRECT' || convType === 'GROUP_CHAT' || convId.startsWith('dm_')) {
      switchView('view-chat');
      initChatView(convId);
    } else {
      await openGroupDetail(convId);
    }
  };
}

async function fetchApi(endpoint, options = {}) {
  if (isNativeApp) {
    try {
      if (endpoint === '/api/info') {
        const info = JSON.parse(window.AndroidBridge.getDeviceInfo());
        const peers = JSON.parse(window.AndroidBridge.getPeers() || '[]');
        return {
          deviceId: info.deviceId,
          deviceName: info.deviceName,
          nameConfigured: info.nameConfigured === true,
          localIPs: [info.ip || '127.0.0.1'],
          httpsPort: info.port || 47811,
          peers: peers,
          isNativeApp: true,
          appVersion: info.appVersion || '',
        };
      }
      if (endpoint === '/api/groups' && (!options.method || options.method === 'GET')) {
        return JSON.parse(window.AndroidBridge.getGroups() || '[]');
      }
      if (endpoint === '/api/groups' && options.method === 'POST') {
        const body = JSON.parse(options.body || '{}');
        if (typeof window.AndroidBridge.createGroupWithMembers === 'function' && body.initialMembers && body.initialMembers.length > 0) {
          return JSON.parse(window.AndroidBridge.createGroupWithMembers(body.name, body.yourName || 'Me', JSON.stringify(body.initialMembers)));
        }
        return JSON.parse(window.AndroidBridge.createGroup(body.name, body.yourName || 'Me'));
      }
      if (endpoint === '/api/groups/join' && options.method === 'POST') {
        const body = JSON.parse(options.body || '{}');
        if (typeof window.AndroidBridge.joinGroupRemote === 'function') {
          return JSON.parse(window.AndroidBridge.joinGroupRemote(body.groupId, body.groupName || '', body.yourName || 'Me', body.claimMemberId || ''));
        }
        if (typeof window.AndroidBridge.joinGroupWithName === 'function') {
          return JSON.parse(window.AndroidBridge.joinGroupWithName(body.groupId, body.groupName || '', body.yourName || 'Me'));
        }
        return JSON.parse(window.AndroidBridge.joinGroup(body.groupId, body.yourName || 'Me'));
      }
      const matchClaimMember = endpoint.match(/^\/api\/groups\/([a-zA-Z0-9_-]+)\/claim-member$/);
      if (matchClaimMember && options.method === 'POST') {
        const body = JSON.parse(options.body || '{}');
        if (typeof window.AndroidBridge.claimMemberSlot === 'function') {
          return JSON.parse(window.AndroidBridge.claimMemberSlot(matchClaimMember[1], body.memberId || '', body.name || ''));
        }
        return { success: false, error: 'Unsupported in this APK version' };
      }
      const matchMessages = endpoint.match(/^\/api\/groups\/([a-zA-Z0-9_-]+)\/messages$/);
      if (matchMessages && (!options.method || options.method === 'GET')) {
        return JSON.parse(window.AndroidBridge.getMessages(matchMessages[1]) || '[]');
      }
      if (matchMessages && options.method === 'POST') {
        const body = JSON.parse(options.body || '{}');
        return JSON.parse(window.AndroidBridge.sendMessage(matchMessages[1], body.text || ''));
      }
      const matchClearMessages = endpoint.match(/^\/api\/groups\/([a-zA-Z0-9_-]+)\/messages\/clear$/);
      if (matchClearMessages && options.method === 'POST') {
        if (typeof window.AndroidBridge.clearChat === 'function') {
          window.AndroidBridge.clearChat(matchClearMessages[1]);
        }
        return { success: true };
      }
      const matchClearEverywhere = endpoint.match(/^\/api\/groups\/([a-zA-Z0-9_-]+)\/messages\/clear-everywhere$/);
      if (matchClearEverywhere && options.method === 'POST') {
        if (typeof window.AndroidBridge.clearChatEverywhere === 'function') {
          window.AndroidBridge.clearChatEverywhere(matchClearEverywhere[1]);
        } else if (typeof window.AndroidBridge.clearChat === 'function') {
          window.AndroidBridge.clearChat(matchClearEverywhere[1]);
        }
        return { success: true };
      }
      const matchRetention = endpoint.match(/^\/api\/groups\/([a-zA-Z0-9_-]+)\/messages\/retention$/);
      if (matchRetention && (!options.method || options.method === 'GET')) {
        if (typeof window.AndroidBridge.getChatRetention === 'function') {
          return { ttlSeconds: Number(window.AndroidBridge.getChatRetention(matchRetention[1])) || 0 };
        }
        return { ttlSeconds: 0 };
      }
      if (matchRetention && options.method === 'POST') {
        const body = JSON.parse(options.body || '{}');
        if (typeof window.AndroidBridge.setChatRetention === 'function') {
          return JSON.parse(window.AndroidBridge.setChatRetention(matchRetention[1], Number(body.ttlSeconds) || 0) || '{"success":true}');
        }
        return { success: true, ttlSeconds: Number(body.ttlSeconds) || 0 };
      }
      if (endpoint === '/api/chats/summaries' && (!options.method || options.method === 'GET')) {
        if (typeof window.AndroidBridge.getChatSummaries === 'function') {
          return JSON.parse(window.AndroidBridge.getChatSummaries() || '{}');
        }
        return {};
      }
      const matchArchive = endpoint.match(/^\/api\/groups\/([a-zA-Z0-9_-]+)\/archive$/);
      if (matchArchive && options.method === 'POST') {
        const body = JSON.parse(options.body || '{}');
        if (typeof window.AndroidBridge.setGroupArchived === 'function') {
          return JSON.parse(window.AndroidBridge.setGroupArchived(matchArchive[1], Boolean(body.archived)) || '{"success":true}');
        }
        return { success: false };
      }
      const matchRecurring = endpoint.match(/^\/api\/groups\/([a-zA-Z0-9_-]+)\/recurring$/);
      if (matchRecurring && (!options.method || options.method === 'GET')) {
        if (typeof window.AndroidBridge.listRecurringExpenses === 'function') {
          return JSON.parse(window.AndroidBridge.listRecurringExpenses(matchRecurring[1]) || '[]');
        }
        return [];
      }
      if (matchRecurring && options.method === 'POST') {
        const body = JSON.parse(options.body || '{}');
        if (typeof window.AndroidBridge.addRecurringExpense === 'function') {
          return JSON.parse(window.AndroidBridge.addRecurringExpense(
            matchRecurring[1],
            body.description || '',
            Number(body.amount) || 0,
            body.paidBy || '',
            JSON.stringify(body.splitBetween || []),
            body.category || 'General',
            body.frequency || 'MONTHLY',
            body.firstDueDate || ''
          ) || '{}');
        }
        return {};
      }
      const matchDelRec = endpoint.match(/^\/api\/recurring\/([a-zA-Z0-9_-]+)$/);
      if (matchDelRec && options.method === 'DELETE') {
        if (typeof window.AndroidBridge.deleteRecurringExpense === 'function') {
          window.AndroidBridge.deleteRecurringExpense(matchDelRec[1]);
        }
        return { success: true };
      }
      if (endpoint === '/api/backup' && (!options.method || options.method === 'GET')) {
        if (typeof window.AndroidBridge.exportFullBackup === 'function') {
          return JSON.parse(window.AndroidBridge.exportFullBackup() || '{}');
        }
        return null;
      }
      if (endpoint === '/api/backup' && options.method === 'POST') {
        if (typeof window.AndroidBridge.importFullBackup === 'function') {
          return JSON.parse(window.AndroidBridge.importFullBackup(options.body || '{}') || '{"success":false}');
        }
        return { success: false, error: 'Backup import requires updated APK' };
      }
      if (endpoint === '/api/invites' && (!options.method || options.method === 'GET')) {
        return JSON.parse(window.AndroidBridge.getPendingInvites() || '[]');
      }
      if (endpoint === '/api/invites/dismiss' && options.method === 'POST') {
        const body = JSON.parse(options.body || '{}');
        window.AndroidBridge.dismissInvite(body.groupId);
        return { success: true };
      }
      const matchInvite = endpoint.match(/^\/api\/groups\/([a-zA-Z0-9_-]+)\/invite$/);
      if (matchInvite && options.method === 'POST') {
        const body = JSON.parse(options.body || '{}');
        window.AndroidBridge.sendGroupInvite(matchInvite[1], body.groupName || 'Group', body.targetDeviceId || '');
        return { success: true };
      }
      const matchGroupMeta = endpoint.match(/^\/api\/groups\/([a-zA-Z0-9_-]+)\/meta$/);
      if (matchGroupMeta && options.method === 'PUT') {
        const body = JSON.parse(options.body || '{}');
        if (typeof window.AndroidBridge.setGroupMeta === 'function') {
          return JSON.parse(window.AndroidBridge.setGroupMeta(
            matchGroupMeta[1],
            body.groupType || body.group_type || 'other',
            body.icon || '',
            body.tripStart || body.trip_start || '',
            body.tripEnd || body.trip_end || ''
          ) || '{"success":true}');
        }
        return { success: false, error: 'Update APK to save group customization' };
      }
      const matchLeave = endpoint.match(/^\/api\/groups\/([a-zA-Z0-9_-]+)\/leave$/);
      if (matchLeave && options.method === 'POST') {
        if (typeof window.AndroidBridge.leaveGroup === 'function') {
          return JSON.parse(window.AndroidBridge.leaveGroup(matchLeave[1]) || '{"success":false}');
        }
        return { success: false, error: 'Please update the APK to leave groups' };
      }
      const matchRemoveMember = endpoint.match(/^\/api\/groups\/([a-zA-Z0-9_-]+)\/members\/([a-zA-Z0-9_-]+)$/);
      if (matchRemoveMember && options.method === 'DELETE') {
        if (typeof window.AndroidBridge.removeMemberFromGroup === 'function') {
          return JSON.parse(window.AndroidBridge.removeMemberFromGroup(matchRemoveMember[1], matchRemoveMember[2]) || '{"success":false}');
        }
        return { success: false, error: 'Please update the APK to remove members' };
      }
      const matchDetail = endpoint.match(/^\/api\/groups\/([a-zA-Z0-9_-]+)$/);
      if (matchDetail && (!options.method || options.method === 'GET')) {
        return JSON.parse(window.AndroidBridge.getGroupDetail(matchDetail[1]));
      }
      if (matchDetail && options.method === 'PUT') {
        const body = JSON.parse(options.body || '{}');
        if (typeof window.AndroidBridge.renameGroup === 'function') {
          return JSON.parse(window.AndroidBridge.renameGroup(matchDetail[1], body.name || ''));
        }
      }
      if (matchDetail && options.method === 'DELETE') {
        window.AndroidBridge.deleteGroup(matchDetail[1]);
        return { success: true };
      }
      const matchAddExp = endpoint.match(/^\/api\/groups\/([a-zA-Z0-9_-]+)\/expenses$/);
      if (matchAddExp && options.method === 'POST') {
        const body = JSON.parse(options.body || '{}');
        return JSON.parse(window.AndroidBridge.addExpense(
          matchAddExp[1],
          body.description,
          body.amount,
          body.paidBy,
          JSON.stringify(body.splitBetween || []),
          body.category || 'General',
          body.date || ''
        ));
      }
      const matchDelExp = endpoint.match(/^\/api\/groups\/([a-zA-Z0-9_-]+)\/expenses\/([a-zA-Z0-9_-]+)$/);
      if (matchDelExp && options.method === 'DELETE') {
        window.AndroidBridge.deleteExpense(matchDelExp[1], matchDelExp[2]);
        return { success: true };
      }
      if (matchDelExp && options.method === 'PUT') {
        const body = JSON.parse(options.body || '{}');
        return JSON.parse(window.AndroidBridge.updateExpense(
          matchDelExp[1],
          matchDelExp[2],
          body.description,
          body.amount,
          body.paidBy,
          JSON.stringify(body.splitBetween || []),
          body.category || 'General',
          body.date || ''
        ));
      }
      const matchSettle = endpoint.match(/^\/api\/groups\/([a-zA-Z0-9_-]+)\/settle$/);
      if (matchSettle && options.method === 'POST') {
        const body = JSON.parse(options.body || '{}');
        return JSON.parse(window.AndroidBridge.settleDebt(
          matchSettle[1],
          body.payerMemberId,
          body.receiverMemberId,
          body.amount
        ));
      }
      if (endpoint === '/api/groups/import-csv' && options.method === 'POST') {
        const body = JSON.parse(options.body || '{}');
        if (body.useLocalFile) {
          return JSON.parse(window.AndroidBridge.importLocalExportCsv());
        } else {
          return JSON.parse(window.AndroidBridge.importCsv(body.csv || '', body.groupId || '', body.groupName || 'Flat Expenses'));
        }
      }
      const matchExport = endpoint.match(/^\/api\/groups\/([a-zA-Z0-9_-]+)\/export-csv$/);
      if (matchExport && (!options.method || options.method === 'GET')) {
        return window.AndroidBridge.exportCsv(matchExport[1]);
      }
      if (endpoint.startsWith('/api/activity')) {
        const urlParams = new URLSearchParams(endpoint.includes('?') ? endpoint.split('?')[1] : '');
        const gid = urlParams.get('groupId') || '';
        return JSON.parse(window.AndroidBridge.getActivityFeed(gid) || '[]');
      }
      if (endpoint === '/api/version') {
        const nativeVer = (typeof window.AndroidBridge.getAppVersion === 'function')
          ? window.AndroidBridge.getAppVersion()
          : '1.2.1';
        return {
          version: nativeVer,
          repo: 'FLAMEPOSEIDON/splitwise-p2p',
          branch: 'main',
          downloadUrl: 'https://github.com/FLAMEPOSEIDON/splitwise-p2p/releases/latest/download/SplitwiseP2P.apk',
          commitsApiUrl: 'https://api.github.com/repos/FLAMEPOSEIDON/splitwise-p2p/commits/main',
        };
      }
      if (endpoint === '/api/peers' && (!options.method || options.method === 'GET')) {
        const peers = JSON.parse(window.AndroidBridge.getPeers() || '[]');
        return { peers, connected: [] };
      }
      if (endpoint === '/api/peers/connect' && options.method === 'POST') {
        const body = JSON.parse(options.body || '{}');
        window.AndroidBridge.connectPeer(body.host, body.port);
        return { success: true, message: `Connecting to ${body.host}:${body.port}` };
      }
      if ((endpoint === '/api/addon/supabase' || endpoint === '/api/addon/mongo') && (!options.method || options.method === 'GET')) {
        if (typeof window.AndroidBridge.getSupabaseConfig === 'function') {
          return JSON.parse(window.AndroidBridge.getSupabaseConfig() || '{}');
        }
        return { enabled: false, mode: 'local', provider: 'supabase', url: '', anonKey: '', connected: false };
      }
      if ((endpoint === '/api/addon/supabase' || endpoint === '/api/addon/mongo') && options.method === 'POST') {
        const body = JSON.parse(options.body || '{}');
        if (typeof window.AndroidBridge.saveSupabaseConfig === 'function') {
          return JSON.parse(window.AndroidBridge.saveSupabaseConfig(Boolean(body.enabled), body.url || '', body.anonKey || '') || '{}');
        }
        return { success: false, error: 'Please update the APK to enable Supabase Cloud Sync' };
      }
      if ((endpoint === '/api/addon/supabase' || endpoint === '/api/addon/mongo') && options.method === 'DELETE') {
        if (typeof window.AndroidBridge.saveSupabaseConfig === 'function') {
          return JSON.parse(window.AndroidBridge.saveSupabaseConfig(false, '', '') || '{}');
        }
        return { success: true, message: 'Cloud sync disabled.' };
      }
      if (endpoint === '/api/addon/supabase/background' && options.method === 'POST') {
        const body = JSON.parse(options.body || '{}');
        if (typeof window.AndroidBridge.setBackgroundSyncEnabled === 'function') {
          return JSON.parse(window.AndroidBridge.setBackgroundSyncEnabled(Boolean(body.enabled)) || '{"success":true}');
        }
        return { success: false, error: 'Please update the APK for background sync toggle' };
      }
      if ((endpoint === '/api/addon/supabase/sync' || endpoint === '/api/addon/mongo/sync') && options.method === 'POST') {
        if (typeof window.AndroidBridge.syncSupabaseNow === 'function') {
          return JSON.parse(window.AndroidBridge.syncSupabaseNow() || '{}');
        }
        return { success: false, error: 'Cloud sync bridge missing' };
      }
      if (endpoint.startsWith('/api/addon/supabase/preview')) {
        const urlParams = new URLSearchParams(endpoint.includes('?') ? endpoint.split('?')[1] : '');
        const gid = urlParams.get('groupId') || '';
        if (typeof window.AndroidBridge.previewRemoteGroup === 'function') {
          return JSON.parse(window.AndroidBridge.previewRemoteGroup(gid) || '{"found":false}');
        }
        return { found: false, error: 'Preview not available' };
      }
    } catch (e) {
      console.error('Android bridge error:', e);
      return null;
    }
  }

  // Web / PWA browser mode
  try {
    const res = await fetch(endpoint, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        ...(options.headers || {}),
      },
    });
    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('text/csv')) {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    }
    const jsonData = contentType.includes('application/json') ? await res.json() : null;
    if (!res.ok) {
      if (jsonData && (jsonData.error || jsonData.message)) return jsonData;
      throw new Error(`HTTP ${res.status}`);
    }
    return jsonData;
  } catch (err) {
    return null;
  }
}

// -------------------------------------------------------------
// 5. WebSocket Live Mesh Sync (Web Mode)
// -------------------------------------------------------------

function connectWebSocket() {
  if (isNativeApp) return;
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${proto}//${window.location.host}/ws`;

  el.statusDot.className = 'status-dot syncing';
  el.statusText.textContent = 'Connecting...';

  try {
    state.ws = new WebSocket(wsUrl);
    state.ws.onopen = () => {
      state.wsConnected = true;
      updateHeaderStatusPill();
      refreshData();
    };
    state.ws.onmessage = (event) => {
      try {
        const parsed = event && event.data ? JSON.parse(event.data) : {};
        if (parsed.type === 'CLOUD_STATUS_CHANGED') {
          loadMongoStatus();
          loadInfo();
          return;
        }
        refreshData();
        if (state.activeGroupId) loadGroupDetail(state.activeGroupId, false);
        if (state.activeChatConversationId) loadMessages(state.activeChatConversationId);
        if (state.activeView === 'view-activity') loadActivityFeed();
      } catch (_) {}
    };
    state.ws.onclose = () => {
      state.wsConnected = false;
      updateHeaderStatusPill();
      setTimeout(connectWebSocket, 4000);
    };
    state.ws.onerror = () => state.ws.close();
  } catch (_) {
    updateHeaderStatusPill();
    setTimeout(connectWebSocket, 4000);
  }
}

function updateHeaderStatusPill() {
  if (!el.statusDot || !el.statusText) return;
  const cloud = state.cloudConfig;
  const isCloudEnabled = Boolean(cloud && (cloud.enabled === true || cloud.mode === 'dual'));
  if (isCloudEnabled) {
    if (cloud.connected === true) {
      el.statusDot.className = 'status-dot online';
      el.statusText.textContent = 'Hybrid';
    } else {
      el.statusDot.className = 'status-dot syncing';
      el.statusText.textContent = cloud.lastError ? 'Local Only' : 'Cloud...';
    }
    return;
  }

  if (isNativeApp) {
    el.statusDot.className = 'status-dot online';
    el.statusText.textContent = 'Nearby';
  } else if (state.wsConnected) {
    el.statusDot.className = 'status-dot online';
    el.statusText.textContent = 'Wi-Fi';
  } else {
    el.statusDot.className = 'status-dot';
    el.statusText.textContent = 'Offline';
  }
}

// -------------------------------------------------------------
// 6. Device Info & Network Mesh Rendering
// -------------------------------------------------------------

async function loadInfo() {
  const info = await fetchApi('/api/info');
  if (info) {
    state.info = info;
    if (!isNativeApp) {
      idbSave('info', { id: 'device_info', ...info });
    }
    renderInfo();
  } else if (!isNativeApp) {
    const cached = await idbGet('info', 'device_info');
    if (cached) {
      state.info = cached;
      renderInfo();
    }
  }
}

function renderInfo() {
  if (!state.info) return;
  const dName = state.info.deviceName || 'You';
  const initial = (dName.replace(/^Android User /i, '')[0] || '👤').toUpperCase();

  // Profile Card in Network View
  if (el.profileCardName) el.profileCardName.textContent = dName;
  if (el.profileCardAvatar) el.profileCardAvatar.textContent = initial;
  if (el.profileCardDevId) el.profileCardDevId.textContent = 'Device: ' + (state.info.deviceId ? state.info.deviceId.slice(0, 8) : '...');

  if (el.profileModalAvatar) el.profileModalAvatar.textContent = initial;
  const profileModalOpen = el.modalProfile && el.modalProfile.classList.contains('open');
  if (el.inputProfileName && !profileModalOpen && document.activeElement !== el.inputProfileName) {
    el.inputProfileName.value = dName;
  }

  if (el.netDeviceId) el.netDeviceId.textContent = state.info.deviceId;
  if (el.netDeviceName) el.netDeviceName.textContent = dName;
  if (el.appVersionLabel && state.info.appVersion) {
    el.appVersionLabel.textContent = `v${state.info.appVersion} • ${GITHUB_REPO}`;
  }

  // Universal pre-fill of user's name (never clobber an open or focused form)
  const createModalOpen = el.modalCreateGroup && el.modalCreateGroup.classList.contains('open');
  const joinModalOpen = el.modalJoinGroup && el.modalJoinGroup.classList.contains('open');
  if (el.createYourName && !createModalOpen && document.activeElement !== el.createYourName) {
    el.createYourName.value = dName;
  }
  if (el.joinYourName && !joinModalOpen && document.activeElement !== el.joinYourName) {
    el.joinYourName.value = dName;
  }

  const primaryIp = state.info.localIPs && state.info.localIPs[0] ? state.info.localIPs[0] : window.location.hostname;
  const port = state.info.httpsPort || 47811;
  if (el.netLocalIp) el.netLocalIp.textContent = `${primaryIp}:${port}`;

  renderPeers(state.info.peers || []);
  updateActiveDirectChatHeaderStatus();
  updateHeaderStatusPill();

  // Automatic onboarding: if user name was never configured, prompt them with Welcome Registration!
  const hasRegistered = localStorage.getItem('splitwise_p2p_registered_name') || (state.info.nameConfigured === true && !dName.startsWith('Android User '));
  const welcomeOpen = el.modalWelcomeRegister && el.modalWelcomeRegister.classList.contains('open');
  if (!hasRegistered && !welcomeOpen) {
    if (el.inputWelcomeName && !el.inputWelcomeName.value && document.activeElement !== el.inputWelcomeName) {
      el.inputWelcomeName.value = (!dName.startsWith('Android User ')) ? dName : '';
    }
    setTimeout(() => {
      const doneNow = localStorage.getItem('splitwise_p2p_registered_name');
      if (!doneNow && el.modalWelcomeRegister && !el.modalWelcomeRegister.classList.contains('open')) {
        openModal('modal-welcome-register');
      }
    }, 350);
  }
}

function getPeerPresenceInfo(p) {
  if (!p) {
    return {
      isNearbyOnline: false,
      isCloud: false,
      isCloudOnline: false,
      isOnline: false,
      isWifi: false,
      isNearby: false,
      isDual: false,
    };
  }
  const typeLower = (p.type || '').toLowerCase();
  const isWifi = Boolean(p.isWifi || p.host || typeLower.includes('wi-fi'));
  const isNearby = Boolean(p.isNearby || typeLower.includes('quick') || typeLower.includes('ble'));
  const isDual = Boolean(p.isDual || (isWifi && isNearby) || typeLower.includes('dual'));
  const isCloud = Boolean(p.isCloud || typeLower.includes('cloud'));
  const isCloudOnline = Boolean(p.isCloudOnline);
  const isNearbyOnline = (isDual || isWifi || isNearby) && (p.connected !== false);
  const isOnline = isNearbyOnline || isCloudOnline;
  return { isNearbyOnline, isCloud, isCloudOnline, isOnline, isWifi, isNearby, isDual };
}

function renderPeers(peers) {
  const countBadge = document.getElementById('mesh-peer-count');

  // Deduplicate peers by deviceId, or fallback to case-insensitive name
  const uniquePeers = [];
  const seenMap = new Map();

  for (const p of (peers || [])) {
    const rawDevId = (p.deviceId || '').trim();
    const rawName = (p.name || '').trim().toLowerCase();
    const key = rawDevId ? ('dev:' + rawDevId) : ('name:' + rawName);
    const flags = getPeerPresenceInfo(p);

    if (seenMap.has(key)) {
      const existing = seenMap.get(key);
      if (flags.isWifi) existing.isWifi = true;
      if (flags.isNearby) existing.isNearby = true;
      if (flags.isDual || (existing.isWifi && existing.isNearby)) {
        existing.isDual = true;
        existing.type = 'Dual Mesh (Wi-Fi + BLE)';
      }
      if (flags.isCloud) existing.isCloud = true;
      if (flags.isCloudOnline) existing.isCloudOnline = true;
      if (p.lastSeenAt && (!existing.lastSeenAt || p.lastSeenAt > existing.lastSeenAt)) {
        existing.lastSeenAt = p.lastSeenAt;
      }
      if (!existing.host && p.host) existing.host = p.host;
      if (!existing.deviceId && p.deviceId) existing.deviceId = p.deviceId;
      if (flags.isOnline) existing.connected = true;
    } else {
      const copy = { ...p, ...flags };
      seenMap.set(key, copy);
      uniquePeers.push(copy);
    }
  }

  // Sort online peers first, then offline cloud peers
  uniquePeers.sort((a, b) => {
    const aOn = getPeerPresenceInfo(a).isOnline ? 1 : 0;
    const bOn = getPeerPresenceInfo(b).isOnline ? 1 : 0;
    if (aOn !== bOn) return bOn - aOn;
    return (b.lastSeenAt || '').localeCompare(a.lastSeenAt || '');
  });

  if (countBadge) {
    countBadge.textContent = uniquePeers.length;
  }
  if (!el.peersListContainer) return;

  const peersSig = JSON.stringify([
    Boolean(state.cloudConfig && state.cloudConfig.enabled),
    uniquePeers.map((p) => {
      const f = getPeerPresenceInfo(p);
      return `${p.deviceId || ''}|${p.name || ''}|${f.isDual ? 1 : 0}|${f.isWifi ? 1 : 0}|${f.isNearby ? 1 : 0}|${f.isCloud ? 1 : 0}|${f.isCloudOnline ? 1 : 0}|${p.host || ''}|${p.lastSeenAt || ''}`;
    }),
  ]);
  if (el.peersListContainer.dataset.renderSig === peersSig) {
    return;
  }
  el.peersListContainer.dataset.renderSig = peersSig;

  if (uniquePeers.length === 0) {
    const cloudEnabled = Boolean(state.cloudConfig && state.cloudConfig.enabled);
    el.peersListContainer.innerHTML = `
      <div class="mesh-empty-state">
        <div class="mesh-radar-icon">📡</div>
        <div class="mesh-empty-title">${cloudEnabled ? 'Scanning Nearby &amp; Cloud Peers...' : 'Scanning for Nearby Friends...'}</div>
        <div class="mesh-empty-sub">
          Keep SettleMint open on both phones.<br>
          ${cloudEnabled
            ? 'Nearby phones (Wi-Fi / Quick Share) and remote friends connected to Supabase appear here with live status!'
            : 'Nearby phones on Quick Share or Wi-Fi appear here automatically!'}
        </div>
        <button class="btn btn-secondary btn-sm" onclick="triggerManualSync()" style="margin-top: 12px;">
          🔄 Refresh Now
        </button>
      </div>
    `;
    return;
  }

  el.peersListContainer.innerHTML = uniquePeers
    .map((p) => {
      const displayName = p.name || 'Nearby Peer';
      const initial = (displayName.replace(/^Android User /i, '')[0] || '📱').toUpperCase();
      const flags = getPeerPresenceInfo(p);

      let badgesHtml = '';
      if (flags.isDual) {
        badgesHtml += `<span class="peer-tech-badge dual">⚡ Dual Mesh</span>`;
      } else if (flags.isWifi) {
        badgesHtml += `<span class="peer-tech-badge wifi">📶 Wi-Fi</span>`;
      } else if (flags.isNearby) {
        badgesHtml += `<span class="peer-tech-badge nearby">⚡ Quick Share</span>`;
      }

      if (flags.isCloud) {
        badgesHtml += `<span class="peer-tech-badge ${flags.isCloudOnline ? 'cloud-online' : 'cloud-offline'}">${flags.isCloudOnline ? '☁️ Cloud Online' : '☁️ Offline'}</span>`;
      }

      let avatarClass = '';
      if (flags.isDual) avatarClass = 'dual';
      else if (flags.isCloud && flags.isCloudOnline) avatarClass = 'cloud-online';
      else if (flags.isCloud && !flags.isOnline) avatarClass = 'cloud-offline';

      const subInfo = p.host
        ? p.host
        : (flags.isCloud && !flags.isOnline && p.lastSeenAt)
          ? `Last seen ${formatRelativeTime(p.lastSeenAt)}`
          : (p.deviceId ? `ID: ${p.deviceId.slice(0, 8)}` : 'Peer');

      const dotClass = flags.isOnline ? '' : 'offline';
      const dotTitle = flags.isOnline ? 'Online' : 'Offline';

      return `
    <div class="mesh-peer-item">
      <div class="peer-avatar-wrapper">
        <div class="peer-avatar ${avatarClass}">${escapeHtml(initial)}</div>
        <div class="peer-online-dot ${dotClass}" title="${dotTitle}"></div>
      </div>
      <div class="peer-info-col">
        <div class="peer-name" title="${escapeHtml(displayName)}">${escapeHtml(displayName)}</div>
        <div class="peer-meta">
          ${badgesHtml}
          <span style="font-family: monospace; font-size: 0.7rem; color: var(--text-dim);">${escapeHtml(subInfo)}</span>
        </div>
      </div>
      <div class="peer-actions-col">
        <button class="btn-peer-chat" data-peer-device-id="${escapeHtml(p.deviceId || '')}" data-peer-name="${escapeHtml(displayName)}" title="Chat with ${escapeHtml(displayName)}">
          💬 Chat
        </button>
      </div>
    </div>
  `;
    })
    .join('');

  if (!el.peersListContainer.dataset.delegatedBound) {
    el.peersListContainer.dataset.delegatedBound = '1';
    el.peersListContainer.addEventListener('click', (e) => {
      const btn = e.target.closest('.btn-peer-chat');
      if (btn) {
        startDirectChatWithPeer(btn.dataset.peerDeviceId || '', btn.dataset.peerName || '');
      }
    });
  }
}

// -------------------------------------------------------------
// 7. Groups & Balance Overview (INR / ₹)
// -------------------------------------------------------------

let inFlightRefreshPromise = null;

async function refreshData() {
  if (inFlightRefreshPromise) return inFlightRefreshPromise;
  inFlightRefreshPromise = (async () => {
    try {
      const [, , groups] = await Promise.all([
        loadInfo(),
        loadPendingInvites(),
        fetchApi('/api/groups'),
      ]);
      if (groups) {
        state.groups = groups;
        if (!isNativeApp) {
          idbSave('groups', { id: 'all_groups', list: groups });
        }
        renderGroups();
      } else if (!isNativeApp) {
        const cached = await idbGet('groups', 'all_groups');
        if (cached && cached.list) {
          state.groups = cached.list;
          renderGroups();
        }
      }
      refreshUnreadBadges();
    } finally {
      inFlightRefreshPromise = null;
    }
  })();
  return inFlightRefreshPromise;
}

let currentActionGroupId = null;

const GROUP_TYPE_DEFAULTS = {
  trip: { label: 'Trip', icon: '✈️', cls: 'type-trip' },
  home: { label: 'Home', icon: '🏠', cls: 'type-home' },
  couple: { label: 'Couple', icon: '❤️', cls: 'type-couple' },
  other: { label: 'Other', icon: '🧾', cls: 'type-other' },
};

const GROUP_EMOJI_OPTIONS = [
  '✈️', '🏖️', '🏔️', '🚗', '🚂', '⛺', '🗺️',
  '🏠', '🏢', '🛋️', '🧹', '🛒', '🍕', '🍻',
  '❤️', '💍', '💑', '🎉', '🎂', '🎬', '☕',
  '🧾', '💼', '💰', '🎮', '⚽', '💡', '📱',
];

function sanitizeGroupType(raw) {
  const t = raw ? String(raw).trim().toLowerCase() : 'other';
  return GROUP_TYPE_DEFAULTS[t] ? t : 'other';
}

function getGroupVisual(group) {
  const type = sanitizeGroupType(group && (group.group_type || group.groupType));
  const def = GROUP_TYPE_DEFAULTS[type];
  const customIcon = group && group.icon ? String(group.icon).trim() : '';
  return {
    type,
    label: def.label,
    cls: def.cls,
    icon: customIcon || def.icon,
    customIcon,
    defaultIcon: def.icon,
  };
}

const TRIP_SHORT_DATE_FMT = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short' });
const _tripDateCache = new Map();

function formatShortTripDate(ymd) {
  if (!ymd || !/^\d{4}-\d{2}-\d{2}$/.test(String(ymd))) return '';
  const key = String(ymd);
  const cached = _tripDateCache.get(key);
  if (cached !== undefined) return cached;
  const [y, m, d] = key.split('-').map(Number);
  let out = key;
  try {
    out = TRIP_SHORT_DATE_FMT.format(new Date(y, m - 1, d));
  } catch (_) {}
  if (_tripDateCache.size > 200) _tripDateCache.clear();
  _tripDateCache.set(key, out);
  return out;
}

function formatTripDateRange(group) {
  if (!group || sanitizeGroupType(group.group_type || group.groupType) !== 'trip') return '';
  const start = (group.trip_start || group.tripStart || '').trim();
  const end = (group.trip_end || group.tripEnd || '').trim();
  if (!start && !end) return '';
  const sTxt = formatShortTripDate(start);
  const eTxt = formatShortTripDate(end);
  if (sTxt && eTxt) return `${sTxt} – ${eTxt}`;
  if (sTxt) return `From ${sTxt}`;
  return `Until ${eTxt}`;
}

function setHomeGroupFilter(mode) {
  state.homeGroupFilter = mode === 'ARCHIVED' ? 'ARCHIVED' : 'ACTIVE';
  renderGroups();
}
window.setHomeGroupFilter = setHomeGroupFilter;

function setHomeBalanceFilter(mode) {
  const allowed = ['ALL', 'OUTSTANDING', 'YOU_OWE', 'OWED_TO_YOU'];
  const clean = allowed.includes(mode) ? mode : 'ALL';
  state.homeBalanceFilter = clean;
  try { localStorage.setItem('settlemint_home_balance_filter', clean); } catch (_) {}
  const menu = document.getElementById('home-balance-filter-menu');
  const btn = document.getElementById('btn-home-balance-filter');
  if (menu) menu.classList.remove('open');
  if (btn) btn.setAttribute('aria-expanded', 'false');
  triggerHaptic();
  renderGroups();
}
window.setHomeBalanceFilter = setHomeBalanceFilter;

function syncHomeBalanceFilterUI() {
  const activeMode = state.homeBalanceFilter || 'ALL';
  const btn = document.getElementById('btn-home-balance-filter');
  const dot = document.getElementById('home-balance-filter-dot');
  if (btn) btn.classList.toggle('filtered', activeMode !== 'ALL');
  if (dot) dot.style.display = activeMode !== 'ALL' ? 'block' : 'none';
  document.querySelectorAll('#home-balance-filter-menu .home-filter-option').forEach((opt) => {
    const isMatch = opt.getAttribute('data-balance-filter') === activeMode;
    opt.classList.toggle('active', isMatch);
    opt.setAttribute('aria-checked', isMatch ? 'true' : 'false');
  });
}

(function bindHomeBalanceFilterDropdown() {
  const btn = document.getElementById('btn-home-balance-filter');
  const menu = document.getElementById('home-balance-filter-menu');
  const wrap = document.getElementById('home-balance-filter-wrap');
  if (!btn || !menu) return;
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const isOpen = menu.classList.toggle('open');
    btn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    triggerHaptic();
  });
  menu.addEventListener('click', (e) => {
    const opt = e.target.closest('[data-balance-filter]');
    if (!opt) return;
    e.stopPropagation();
    setHomeBalanceFilter(opt.getAttribute('data-balance-filter'));
  });
  document.addEventListener('click', (e) => {
    if (wrap && !wrap.contains(e.target) && menu.classList.contains('open')) {
      menu.classList.remove('open');
      btn.setAttribute('aria-expanded', 'false');
    }
  });
})();

function openGroupActions(groupId) {
  currentActionGroupId = groupId;
  const group = state.groups.find((g) => g.id === groupId);
  if (!group) return;

  const actionTitle = document.getElementById('action-sheet-title');
  const actionSubtitle = document.getElementById('action-sheet-subtitle');
  const actionAvatar = document.getElementById('action-sheet-avatar');
  const archiveLabel = document.getElementById('btn-sheet-archive-label');
  const vis = getGroupVisual(group);

  if (actionTitle) actionTitle.textContent = group.name;
  if (actionSubtitle) actionSubtitle.textContent = `${vis.label} • ${group.members ? group.members.length : 0} members • ${group.expenseCount || 0} expenses`;
  if (actionAvatar) {
    actionAvatar.textContent = vis.icon;
    actionAvatar.className = `group-avatar ${vis.cls}`;
  }
  if (archiveLabel) archiveLabel.textContent = group.archived ? 'Unarchive Group' : 'Archive Group';

  openModal('modal-group-actions');
}

window.openGroupActions = openGroupActions;

function openGroupInfo(groupId) {
  const group = state.groups.find((g) => g.id === groupId);
  if (!group) return;

  const infoAvatar = document.getElementById('info-modal-avatar');
  const infoName = document.getElementById('info-modal-name');
  const infoIdBadge = document.getElementById('info-modal-id-badge');
  const infoMembersCount = document.getElementById('info-modal-members-count');
  const infoExpensesCount = document.getElementById('info-modal-expenses-count');
  const infoTotalSpend = document.getElementById('info-modal-total-spend');
  const infoMembersList = document.getElementById('info-modal-members-list');
  const vis = getGroupVisual(group);

  if (infoAvatar) {
    infoAvatar.textContent = vis.icon;
    infoAvatar.className = `group-avatar ${vis.cls}`;
  }
  if (infoName) infoName.textContent = group.name;
  if (infoIdBadge) {
    infoIdBadge.textContent = `ID: ${group.id.slice(0, 8)}... (Tap to copy)`;
    infoIdBadge.setAttribute('data-gid', group.id);
  }
  if (infoMembersCount) infoMembersCount.textContent = group.members ? group.members.length : 0;
  if (infoExpensesCount) infoExpensesCount.textContent = group.expenseCount || 0;
  const spendVal = group.totalSpend !== undefined ? group.totalSpend : (group.totalAmount || 0);
  if (infoTotalSpend) infoTotalSpend.textContent = formatMoney(spendVal);

  if (infoMembersList && group.members) {
    const myDevId = state.info && state.info.deviceId;
    const isOwner = Boolean(myDevId && group.created_by && group.created_by === myDevId);
    infoMembersList.innerHTML = group.members.map((m) => {
      const isMe = myDevId && m.device_id === myDevId;
      const isGroupOwner = Boolean(group.created_by && m.device_id === group.created_by);
      const ownerBadge = isGroupOwner ? '<span class="member-owner-badge">👑 Owner</span>' : '';
      const removeBtn = (isOwner && !isMe)
        ? `<button type="button" class="btn btn-secondary btn-sm btn-remove-member btn-info-remove-member" data-group-id="${escapeHtml(group.id)}" data-member-id="${escapeHtml(m.id)}" data-member-name="${escapeHtml(m.name)}">Remove</button>`
        : `<div style="font-size: 0.72rem; color: var(--text-dim); font-family: monospace;">${(m.device_id || 'local').slice(0, 8)}</div>`;
      return `
        <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 12px; background: var(--bg-card); border-radius: 8px; border: 1px solid var(--border);">
          <div style="font-weight: 600; font-size: 0.9rem; min-width: 0; overflow-wrap: anywhere;">${escapeHtml(m.name)} ${isMe ? '<span style="color:var(--primary); font-size:0.75rem;">(You)</span>' : ''}${ownerBadge}</div>
          ${removeBtn}
        </div>
      `;
    }).join('');
    if (!infoMembersList.dataset.delegatedBound) {
      infoMembersList.dataset.delegatedBound = '1';
      infoMembersList.addEventListener('click', (e) => {
        const btn = e.target.closest('.btn-info-remove-member');
        if (!btn) return;
        removeMemberFromGroup(btn.dataset.groupId || '', btn.dataset.memberId || '', btn.dataset.memberName || '');
      });
    }
  }

  openModal('modal-group-info');
}

window.openGroupInfo = openGroupInfo;

function attachGroupCardEvents() {
  const container = el.groupListContainer;
  if (!container || container.dataset.delegatedBound === '1') return;
  container.dataset.delegatedBound = '1';

  let pressTimer = null;
  let pressedCard = null;
  let startX = 0;
  let startY = 0;
  let didLongPress = false;

  const cancelPress = () => {
    clearTimeout(pressTimer);
    pressTimer = null;
    pressedCard = null;
  };

  const getGroupId = (target) => {
    const card = target && target.closest ? target.closest('.group-card[data-group-id]') : null;
    return card ? card.getAttribute('data-group-id') : null;
  };

  const startPress = (e) => {
    if (e.target && e.target.closest && e.target.closest('.btn-group-dots')) return;
    const card = e.target && e.target.closest ? e.target.closest('.group-card[data-group-id]') : null;
    if (!card) return;
    const groupId = card.getAttribute('data-group-id');
    if (!groupId) return;
    didLongPress = false;
    pressedCard = card;
    const touch = e.touches ? e.touches[0] : e;
    startX = touch.clientX;
    startY = touch.clientY;
    clearTimeout(pressTimer);
    pressTimer = setTimeout(() => {
      if (!pressedCard) return;
      didLongPress = true;
      if (navigator.vibrate) {
        try { navigator.vibrate(40); } catch (_) {}
      }
      openGroupActions(groupId);
    }, 480);
  };

  const movePress = (e) => {
    if (!pressTimer) return;
    const touch = e.touches ? e.touches[0] : e;
    if (Math.abs(touch.clientX - startX) > 10 || Math.abs(touch.clientY - startY) > 10) {
      cancelPress();
    }
  };

  container.addEventListener('touchstart', startPress, { passive: true });
  container.addEventListener('touchmove', movePress, { passive: true });
  container.addEventListener('touchend', cancelPress, { passive: true });
  container.addEventListener('touchcancel', cancelPress, { passive: true });
  container.addEventListener('mousedown', startPress);
  container.addEventListener('mousemove', movePress);
  container.addEventListener('mouseup', cancelPress);
  container.addEventListener('mouseleave', cancelPress);

  container.addEventListener('contextmenu', (e) => {
    const groupId = getGroupId(e.target);
    if (!groupId) return;
    e.preventDefault();
    openGroupActions(groupId);
  });

  container.addEventListener('click', (e) => {
    const dotsBtn = e.target && e.target.closest ? e.target.closest('.btn-group-dots') : null;
    if (dotsBtn) {
      const groupId = dotsBtn.getAttribute('data-dots-id') || getGroupId(dotsBtn);
      if (groupId) {
        e.stopPropagation();
        e.preventDefault();
        openGroupActions(groupId);
      }
      return;
    }
    const groupId = getGroupId(e.target);
    if (!groupId) return;
    if (didLongPress) {
      didLongPress = false;
      return;
    }
    openGroupDetail(groupId);
  });
}

function renderGroups() {
  let totalOwed = 0;
  let totalOwe = 0;

  const archivedCount = state.groups.filter((g) => g.archived).length;
  const archiveTabsEl = document.getElementById('home-archive-tabs');
  const activeTabBtn = document.getElementById('btn-filter-groups-active');
  const archivedTabBtn = document.getElementById('btn-filter-groups-archived');
  const archivedCountEl = document.getElementById('archived-group-count');

  if (archivedCount === 0 && state.homeGroupFilter === 'ARCHIVED') {
    state.homeGroupFilter = 'ACTIVE';
  }
  if (archiveTabsEl) {
    archiveTabsEl.style.display = archivedCount > 0 ? 'flex' : 'none';
  }
  if (archivedCountEl) archivedCountEl.textContent = archivedCount;
  if (activeTabBtn) activeTabBtn.classList.toggle('active', state.homeGroupFilter !== 'ARCHIVED');
  if (archivedTabBtn) archivedTabBtn.classList.toggle('active', state.homeGroupFilter === 'ARCHIVED');

  for (const g of state.groups) {
    if (g.archived) continue;
    let bal = 0;
    if (state.info && g.members) {
      const me = g.members.find((m) => m.device_id === state.info.deviceId);
      if (me && g.balances && g.balances[me.id] !== undefined) {
        bal = g.balances[me.id];
      }
    }
    if (bal > 0.01) totalOwed += bal;
    else if (bal < -0.01) totalOwe += Math.abs(bal);
  }
  updateHeroBalance(totalOwed, totalOwe);

  const myDevId = state.info ? state.info.deviceId : '';
  const balFilter = state.homeBalanceFilter || 'ALL';
  syncHomeBalanceFilterUI();

  const getMyBal = (g) => {
    if (myDevId && g.members) {
      const me = g.members.find((m) => m.device_id === myDevId);
      if (me && g.balances && g.balances[me.id] !== undefined) {
        return Number(g.balances[me.id]) || 0;
      }
    }
    return 0;
  };

  const tabGroups = state.groups.filter((g) =>
    state.homeGroupFilter === 'ARCHIVED' ? Boolean(g.archived) : !g.archived
  );

  const visibleGroups = tabGroups.filter((g) => {
    if (balFilter === 'ALL') return true;
    const b = getMyBal(g);
    if (balFilter === 'OUTSTANDING') return Math.abs(b) > 0.01;
    if (balFilter === 'YOU_OWE') return b < -0.01;
    if (balFilter === 'OWED_TO_YOU') return b > 0.01;
    return true;
  });

  const groupsSig = JSON.stringify([
    state.homeGroupFilter,
    balFilter,
    myDevId,
    visibleGroups.map((g) => {
      const myBal = getMyBal(g);
      return `${g.id}|${g.name}|${g.group_type || 'other'}|${g.icon || ''}|${g.trip_start || ''}|${g.trip_end || ''}|${g.members ? g.members.length : 0}|${g.expenseCount || 0}|${myBal}|${g.archived ? 1 : 0}`;
    }),
  ]);
  if (el.groupListContainer.dataset.renderSig === groupsSig) {
    return;
  }
  el.groupListContainer.dataset.renderSig = groupsSig;

  if (visibleGroups.length === 0) {
    if (state.groups.length === 0) {
      el.groupListContainer.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-icon">👥</div>
        <h3>No groups yet</h3>
        <p>Create a group with your friends, join one, or import an existing Splitwise CSV export.</p>
        <div style="display: flex; gap: 10px; justify-content: center; margin-top: 10px;">
          <button class="btn btn-primary" onclick="openModal('modal-create-group')">Create a Group</button>
          <button class="btn btn-secondary" onclick="openModal('modal-import-csv')">📥 Import export.csv</button>
        </div>
      </div>
    `;
    } else if (balFilter !== 'ALL' && tabGroups.length > 0) {
      const filterLabel = balFilter === 'OUTSTANDING'
        ? 'outstanding balances'
        : (balFilter === 'YOU_OWE' ? 'groups you owe' : 'groups that owe you');
      el.groupListContainer.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-icon">✨</div>
        <h3>No ${filterLabel}</h3>
        <p>You're all clear for this filter.</p>
        <button type="button" class="btn btn-secondary btn-sm" style="margin-top: 10px;" onclick="setHomeBalanceFilter('ALL')">Show all groups</button>
      </div>
    `;
    } else {
      el.groupListContainer.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-icon">📦</div>
        <h3>No active groups</h3>
        <p>All your groups are archived. Switch to the Archived tab above to view or restore them.</p>
      </div>
    `;
    }
    return;
  }

  let html = '';
  for (const g of visibleGroups) {
    const myBalance = getMyBal(g);
    const vis = getGroupVisual(g);
    const tripRange = formatTripDateRange(g);

    let balanceHtml = '';
    if (myBalance > 0.01) {
      balanceHtml = `
        <div class="group-balance-status" style="color: var(--primary);">you are owed</div>
        <div class="group-balance-amount" style="color: var(--primary);">${formatMoney(myBalance)}</div>
      `;
    } else if (myBalance < -0.01) {
      balanceHtml = `
        <div class="group-balance-status" style="color: var(--rose);">you owe</div>
        <div class="group-balance-amount" style="color: var(--rose);">${formatMoney(myBalance)}</div>
      `;
    } else {
      balanceHtml = `
        <div class="group-balance-status">settled</div>
        <div class="group-balance-amount" style="color: var(--text-dim);">₹0.00</div>
      `;
    }

    html += `
      <div class="group-card" data-group-id="${g.id}">
        <div class="group-info">
          <div class="group-avatar ${vis.cls}">${escapeHtml(vis.icon)}</div>
          <div style="min-width: 0;">
            <div class="group-name">${escapeHtml(g.name)}</div>
            <div class="group-meta">${g.members ? g.members.length : 0} members • ${g.expenseCount || 0} expenses</div>
            ${tripRange ? `<div class="group-trip-date-pill">📅 ${escapeHtml(tripRange)}</div>` : ''}
          </div>
        </div>
        <div class="group-card-right">
          <div class="group-balance">${balanceHtml}</div>
          <button type="button" class="btn-group-dots" data-dots-id="${g.id}" title="Options" aria-label="Group options">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
              <circle cx="12" cy="5" r="2.2"/>
              <circle cx="12" cy="12" r="2.2"/>
              <circle cx="12" cy="19" r="2.2"/>
            </svg>
          </button>
        </div>
      </div>
    `;
  }

  el.groupListContainer.innerHTML = html;
  attachGroupCardEvents();
}

function updateHeroBalance(totalOwed, totalOwe) {
  const net = totalOwed - totalOwe;
  el.heroOwed.textContent = formatMoney(totalOwed);
  el.heroOwe.textContent = formatMoney(totalOwe);

  if (net > 0.01) {
    el.heroBalance.className = 'hero-balance positive';
    el.heroBalance.textContent = `+${formatMoney(net)}`;
  } else if (net < -0.01) {
    el.heroBalance.className = 'hero-balance negative';
    el.heroBalance.textContent = `-${formatMoney(net)}`;
  } else {
    el.heroBalance.className = 'hero-balance zero';
    el.heroBalance.textContent = '₹0.00';
  }
}

// -------------------------------------------------------------
// 8. Group Detail View (Categories, Dates, Filters, Balances)
// -------------------------------------------------------------

async function openGroupDetail(groupId) {
  state.activeGroupId = groupId;
  state.categoryFilter = 'ALL';
  state.searchQuery = '';
  state.totalPeriodMode = 'MONTH';
  state.totalSelectedYearMonth = getCurrentYearMonth();
  state.totalPickerYear = new Date().getFullYear();
  if (el.expenseSearchInput) el.expenseSearchInput.value = '';

  document.querySelectorAll('#category-filter-chips .filter-chip').forEach((c) => {
    c.classList.toggle('active', c.getAttribute('data-cat') === 'ALL');
  });

  switchView('view-group-detail');
  switchDetailTab('expenses');
  await loadGroupDetail(groupId);
}

async function loadGroupDetail(groupId, showLoader = true) {
  if (showLoader && !isNativeApp) {
    el.expensesListContainer.dataset.renderSig = '';
    el.expensesListContainer.innerHTML = Array.from({ length: 4 }, () => '<div class="skeleton-card"></div>').join('');
  }

  const data = await fetchApi(`/api/groups/${groupId}`);
  if (data) {
    state.currentGroupData = data;
    if (!isNativeApp) {
      idbSave('groupData', { groupId, ...data });
    }
    renderGroupDetail();
  } else if (!isNativeApp) {
    const cached = await idbGet('groupData', groupId);
    if (cached) {
      state.currentGroupData = cached;
      renderGroupDetail();
    }
  }
}

function renderGroupDetail() {
  const data = state.currentGroupData;
  if (!data || !data.group) return;

  el.detailGroupName.textContent = data.group.name;
  el.detailGroupId.textContent = `ID: ${data.group.id.slice(0, 8)}...`;
  el.detailGroupId.setAttribute('data-id', data.group.id);
  const detailAvatar = document.getElementById('detail-group-avatar');
  const detailDates = document.getElementById('detail-group-dates');
  const vis = getGroupVisual(data.group);
  if (detailAvatar) {
    detailAvatar.textContent = vis.icon;
    detailAvatar.className = `group-avatar ${vis.cls} detail-group-avatar`;
  }
  if (detailDates) {
    const tripRange = formatTripDateRange(data.group);
    if (tripRange) {
      detailDates.textContent = `📅 ${tripRange}`;
      detailDates.style.display = 'inline-flex';
    } else {
      detailDates.textContent = '';
      detailDates.style.display = 'none';
    }
  }

  const totalSpend = (data.expenses || []).reduce((acc, e) => acc + (e.deleted ? 0 : e.amount), 0);
  el.detailGroupMeta.textContent = `${data.members.length} members • Total spend: ${formatMoney(totalSpend)}`;

  let myBalance = 0;
  if (state.info && data.members) {
    const me = data.members.find((m) => m.device_id === state.info.deviceId);
    if (me && data.balances && data.balances[me.id] !== undefined) {
      myBalance = data.balances[me.id];
    }
  }

  if (myBalance > 0.01) {
    el.detailGroupBalance.className = 'hero-balance positive';
    el.detailGroupBalance.textContent = `You are owed ${formatMoney(myBalance)}`;
  } else if (myBalance < -0.01) {
    el.detailGroupBalance.className = 'hero-balance negative';
    el.detailGroupBalance.textContent = `You owe ${formatMoney(myBalance)}`;
  } else {
    el.detailGroupBalance.className = 'hero-balance zero';
    el.detailGroupBalance.textContent = 'You are settled up';
  }

  const activeTab = state.activeDetailTab || 'expenses';
  if (el.membersListContainer && activeTab !== 'members') el.membersListContainer.dataset.renderSig = '';
  if (el.totalTabContainer && activeTab !== 'total') el.totalTabContainer.dataset.renderSig = '';

  if (activeTab === 'expenses') {
    renderExpensesList(data.expenses || [], data.members || []);
  } else if (activeTab === 'balances') {
    renderBalancesAndSettlements(
      data.balances || {},
      data.settlements || [],
      data.members || [],
      data.expenses || [],
      data.simplifiedSettlements || null
    );
    loadRecurringExpenses(data.group.id);
  } else if (activeTab === 'members') {
    renderMembersList(data.members || [], data.group.id);
    renderGroupQrCode(data.group);
  } else if (activeTab === 'total') {
    renderTotalTab(data.expenses || [], data.members || [], data.balances || {});
  }
}

function buildDisambiguatedMemberMap(members, formerMembers = null) {
  const myDeviceId = state.info && state.info.deviceId;
  const myDevName = state.info && state.info.deviceName;
  const nameCounts = {};
  for (const m of (members || [])) {
    const isMe = myDeviceId && m.device_id === myDeviceId;
    const rawName = (isMe && myDevName ? myDevName : (m.name || 'Member')).trim();
    const lower = rawName.toLowerCase();
    nameCounts[lower] = (nameCounts[lower] || 0) + 1;
  }
  const map = {};
  for (const m of (members || [])) {
    const isMe = myDeviceId && m.device_id === myDeviceId;
    const baseName = (isMe && myDevName ? myDevName : (m.name || 'Member')).trim();
    const isDup = (nameCounts[baseName.toLowerCase()] || 0) > 1;
    const tag = (!isMe && isDup && m.device_id) ? ` • ${m.device_id.slice(0, 4)}` : '';
    map[m.id] = `${baseName}${tag}${isMe ? ' (You)' : ''}`;
  }
  const former = Array.isArray(formerMembers)
    ? formerMembers
    : ((state.currentGroupData && Array.isArray(state.currentGroupData.formerMembers)) ? state.currentGroupData.formerMembers : []);
  for (const fm of former) {
    const fmId = fm && (fm.member_id || fm.id);
    if (fmId && !map[fmId]) {
      map[fmId] = `${(fm.name || 'Member').trim()} (left)`;
    }
  }
  return map;
}

function renderExpensesList(expenses, members) {
  const memberMap = buildDisambiguatedMemberMap(members);

  let activeExpenses = expenses.filter((e) => !e.deleted);

  // Category filter
  if (state.categoryFilter !== 'ALL') {
    activeExpenses = activeExpenses.filter((e) => (e.category || 'General').toLowerCase() === state.categoryFilter.toLowerCase());
  }

  // Search filter
  if (state.searchQuery.trim().length > 0) {
    const q = state.searchQuery.toLowerCase();
    activeExpenses = activeExpenses.filter((e) => {
      let pText = '';
      if (typeof e.paid_by === 'string' && e.paid_by.startsWith('[')) {
        try {
          const arr = JSON.parse(e.paid_by);
          pText = arr.map(p => memberMap[p.memberId] || '').join(' ');
        } catch (_) {}
      } else {
        pText = memberMap[e.paid_by] || '';
      }
      const desc = (e.description || '').toLowerCase();
      const cat = (e.category || '').toLowerCase();
      return desc.includes(q) || pText.toLowerCase().includes(q) || cat.includes(q);
    });
  }

  const myDeviceId = state.info && state.info.deviceId;
  const myMember = myDeviceId ? (members || []).find((m) => m.device_id === myDeviceId) : null;
  const myMemberId = myMember ? myMember.id : null;

  const expSig = JSON.stringify([
    state.categoryFilter,
    state.searchQuery,
    myMemberId,
    Object.values(memberMap),
    activeExpenses.map(
      (e) =>
        `${e.id}|${e.updated_hlc || e.hlc}|${e.amount}|${e.description}|${e.category}|${e.date}|${JSON.stringify(e.paid_by)}|${JSON.stringify(e.split_between)}`
    ),
  ]);
  if (el.expensesListContainer.dataset.renderSig === expSig) {
    return;
  }
  el.expensesListContainer.dataset.renderSig = expSig;

  if (activeExpenses.length === 0) {
    el.expensesListContainer.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-icon">🧾</div>
        <h3>No matching expenses</h3>
        <p>Tap + to record an expense or clear filters.</p>
      </div>
    `;
    return;
  }

  el.expensesListContainer.innerHTML = activeExpenses
    .map((e) => {
      const { paidMap, shareMap, splitCount, payerList } = parseExpenseFlowsJS(e);
      let payerText = '';
      if (payerList && payerList.length > 0) {
        payerText = payerList.map((p) => `${memberMap[p.memberId] || 'Someone'} (${formatMoney(p.amount)})`).join(', ');
      } else {
        payerText = memberMap[e.paid_by] || 'Someone';
      }

      const isPayment =
        (e.category || '').toLowerCase() === 'payment' ||
        (e.description || '').toLowerCase().startsWith('payment:');
      const cat = isPayment ? 'Payment' : (e.category || 'General');
      const icon = isPayment ? '🤝' : (CATEGORY_ICONS[cat] || '🧾');
      const formattedDate = formatDate(e.date);

      const paidSub = isPayment
        ? `Settled ${formatMoney(e.amount)}`
        : `${escapeHtml(payerText)} paid ${formatMoney(e.amount)}`;

      const involvedIds = new Set([
        ...Object.keys(paidMap).filter((id) => (paidMap[id] || 0) > 0.001),
        ...Object.keys(shareMap).filter((id) => (shareMap[id] || 0) > 0.001),
      ]);

      const excludedNames = isPayment && (e.description || '').startsWith('Payment: ') && splitCount <= 1
        ? []
        : members.filter((m) => !involvedIds.has(m.id)).map((m) => memberMap[m.id] || m.name);

      let stakeHtml = '';
      if (!isPayment && splitCount > 0) {
        let myTag = '';
        if (myMemberId) {
          const myNet = Math.round(((paidMap[myMemberId] || 0) - (shareMap[myMemberId] || 0)) * 100) / 100;
          if (!involvedIds.has(myMemberId)) {
            myTag = `<span class="expense-stake-pill neutral">You are not involved</span>`;
          } else if (myNet > 0.01) {
            myTag = `<span class="expense-stake-pill lent">You get back ${formatMoney(myNet)}</span>`;
          } else if (myNet < -0.01) {
            myTag = `<span class="expense-stake-pill owe">You owe ${formatMoney(Math.abs(myNet))}</span>`;
          }
        }
        const splitMeta = `<span class="expense-stake-pill neutral">Split: ${splitCount} ${splitCount === 1 ? 'person' : 'people'}</span>`;
        stakeHtml = `<div class="expense-stake-row">${myTag}${splitMeta}</div>`;
      }

      let excludedBadge = '';
      if (excludedNames.length > 0) {
        const label =
          excludedNames.length === 1
            ? `${excludedNames[0]} is excluded from this payment`
            : `${excludedNames.join(', ')} are excluded from this payment`;
        excludedBadge = `<div class="excluded-highlight-pill">🚫 ${escapeHtml(label)}</div>`;
      }

      return `
      <div class="expense-item">
        <div class="expense-left">
          <div class="expense-icon">${icon}</div>
          <div>
            <div class="expense-title">${escapeHtml(e.description)}</div>
            <div class="expense-sub">
              ${paidSub}
              ${formattedDate ? ` • <span class="expense-date">${formattedDate}</span>` : ''}
              <span class="cat-badge">${icon} ${escapeHtml(cat)}</span>
            </div>
            ${stakeHtml}
            ${excludedBadge}
          </div>
        </div>
        <div class="expense-right">
          <div class="expense-amount">${formatMoney(e.amount)}</div>
          <div class="expense-actions">
            <button type="button" class="btn-action" data-exp-action="share" data-exp-id="${escapeHtml(e.id)}" title="Share to Group Chat">💬</button>
            <button type="button" class="btn-action btn-edit" data-exp-action="edit" data-exp-id="${escapeHtml(e.id)}" title="Edit">✏️</button>
            <button type="button" class="btn-action btn-del" data-exp-action="delete" data-exp-id="${escapeHtml(e.id)}" title="Delete">&times;</button>
          </div>
        </div>
      </div>
    `;
    })
    .join('');

  if (!el.expensesListContainer.dataset.delegatedBound) {
    el.expensesListContainer.dataset.delegatedBound = '1';
    el.expensesListContainer.addEventListener('click', (evt) => {
      const btn = evt.target.closest('[data-exp-action][data-exp-id]');
      if (!btn) return;
      const action = btn.dataset.expAction;
      const expId = btn.dataset.expId;
      if (!expId) return;
      if (action === 'share') shareExpenseToChat(expId);
      else if (action === 'edit') openEditExpenseModal(expId);
      else if (action === 'delete') deleteExpense(expId);
    });
  }
}

function parseExpenseFlowsJS(exp) {
  const paidMap = {};
  let payerList = null;
  const amount = Number(exp.amount) || 0;
  if (typeof exp.paid_by === 'string' && exp.paid_by.startsWith('[')) {
    try {
      const arr = JSON.parse(exp.paid_by);
      if (Array.isArray(arr)) {
        payerList = arr;
        for (let i = 0; i < arr.length; i++) {
          const p = arr[i];
          if (p && p.memberId) {
            paidMap[p.memberId] = (paidMap[p.memberId] || 0) + (Number(p.amount) || 0);
          }
        }
      }
    } catch (_) {
      if (exp.paid_by) paidMap[exp.paid_by] = (paidMap[exp.paid_by] || 0) + amount;
    }
  } else if (Array.isArray(exp.paid_by)) {
    payerList = exp.paid_by;
    for (let i = 0; i < exp.paid_by.length; i++) {
      const p = exp.paid_by[i];
      if (p && p.memberId) {
        paidMap[p.memberId] = (paidMap[p.memberId] || 0) + (Number(p.amount) || 0);
      }
    }
  } else if (exp.paid_by) {
    paidMap[exp.paid_by] = (paidMap[exp.paid_by] || 0) + amount;
  }

  const shareMap = {};
  const split = exp.split_between || [];
  let splitCount = 0;
  const hasCustomShares = split.some((item) => typeof item === 'object' && item !== null && typeof item.share === 'number');
  if (hasCustomShares) {
    split.forEach((item) => {
      const memId = typeof item === 'object' ? item.memberId : item;
      const share = typeof item === 'object' ? (Number(item.share) || 0) : (amount / (split.length || 1));
      if (memId && share > 0.001) {
        shareMap[memId] = (shareMap[memId] || 0) + share;
        splitCount += 1;
      }
    });
  } else if (split.length > 0) {
    const share = amount / split.length;
    split.forEach((memId) => {
      if (memId) {
        shareMap[memId] = (shareMap[memId] || 0) + share;
        splitCount += 1;
      }
    });
  }
  return { paidMap, shareMap, splitCount, payerList };
}

function buildPairwiseBreakdown(fromId, toId, expenses) {
  const rows = [];
  for (const exp of (expenses || [])) {
    if (exp.deleted) continue;
    const { paidMap, shareMap } = parseExpenseFlowsJS(exp);
    const involved = new Set([...Object.keys(paidMap), ...Object.keys(shareMap)]);
    if (!involved.has(fromId) || !involved.has(toId)) continue;

    let totalCred = 0;
    const netMap = {};
    for (const mId of involved) {
      const net = (paidMap[mId] || 0) - (shareMap[mId] || 0);
      netMap[mId] = net;
      if (net > 0.0001) totalCred += net;
    }
    if (totalCred <= 0.0001) continue;

    let delta = 0;
    const nFrom = netMap[fromId] || 0;
    const nTo = netMap[toId] || 0;
    if (nFrom < -0.0001 && nTo > 0.0001) {
      delta = (-nFrom) * (nTo / totalCred);
    } else if (nTo < -0.0001 && nFrom > 0.0001) {
      delta = -((-nTo) * (nFrom / totalCred));
    }

    const rounded = Math.round(delta * 100) / 100;
    if (Math.abs(rounded) >= 0.01) {
      rows.push({
        description: exp.description || 'Expense',
        delta: rounded,
      });
    }
  }
  return rows;
}

function buildSettlementBreakdownRowsHtml(fromId, toId, expenses, memberMap) {
  const fromName = memberMap[fromId] || fromId;
  const toName = memberMap[toId] || toId;
  const rows = buildPairwiseBreakdown(fromId, toId, expenses);
  if (rows.length === 0) {
    return '<div class="settlement-breakdown-row"><span>Direct balance adjustment</span></div>';
  }
  return rows
    .map((r) => {
      const signText =
        r.delta > 0
          ? `<span class="pos">+${formatMoney(r.delta)} (${escapeHtml(fromName)} owes ${escapeHtml(toName)})</span>`
          : `<span class="neg">-${formatMoney(Math.abs(r.delta))} (${escapeHtml(toName)} owes ${escapeHtml(fromName)})</span>`;
      return `
        <div class="settlement-breakdown-row">
          <span>${escapeHtml(r.description)}</span>
          <span>${signText}</span>
        </div>
      `;
    })
    .join('');
}

function toggleSettlementBreakdown(domId, breakdownKey, btnEl) {
  if (breakdownKey) {
    if (state.expandedBreakdownKeys.has(breakdownKey)) {
      state.expandedBreakdownKeys.delete(breakdownKey);
    } else {
      state.expandedBreakdownKeys.add(breakdownKey);
    }
  }
  const box = document.getElementById(domId);
  if (!box) return;
  const isNowOpen = breakdownKey
    ? state.expandedBreakdownKeys.has(breakdownKey)
    : box.style.display === 'none';
  if (isNowOpen && box.dataset.populated !== '1' && btnEl) {
    const fromId = btnEl.dataset.fromId || '';
    const toId = btnEl.dataset.toId || '';
    const data = state.currentGroupData;
    const memberMap = buildDisambiguatedMemberMap((data && data.members) || []);
    box.innerHTML = buildSettlementBreakdownRowsHtml(fromId, toId, (data && data.expenses) || [], memberMap);
    box.dataset.populated = '1';
  }
  box.style.display = isNowOpen ? 'block' : 'none';
  if (btnEl) {
    btnEl.textContent = isNowOpen ? 'Hide ▴' : 'Why? ▾';
    btnEl.setAttribute('aria-expanded', isNowOpen ? 'true' : 'false');
  }
}
window.toggleSettlementBreakdown = toggleSettlementBreakdown;

function toggleMemberBalanceAccordion(memberId) {
  if (state.expandedMemberIds.has(memberId)) {
    state.expandedMemberIds.delete(memberId);
  } else {
    state.expandedMemberIds.add(memberId);
  }
  const card = document.getElementById(`member-balance-card-${memberId}`);
  const body = document.getElementById(`member-balance-body-${memberId}`);
  if (card && body) {
    const isExpanded = state.expandedMemberIds.has(memberId);
    card.classList.toggle('expanded', isExpanded);
    body.style.display = isExpanded ? 'block' : 'none';
  }
}
window.toggleMemberBalanceAccordion = toggleMemberBalanceAccordion;

function renderBalancesAndSettlements(balances, settlements, members, expenses = [], simplifiedSettlements = null) {
  const memberMap = buildDisambiguatedMemberMap(members);
  const myDeviceId = state.info && state.info.deviceId;
  const myMember = myDeviceId ? (members || []).find((m) => m.device_id === myDeviceId) : null;
  const myMemberId = myMember ? myMember.id : null;

  const useSimplified = Boolean(state.simplifyDebts && Array.isArray(simplifiedSettlements));
  const activeSettlements = useSimplified ? (simplifiedSettlements || []) : (settlements || []);

  if (el.btnToggleSimplifyDebts) {
    el.btnToggleSimplifyDebts.classList.toggle('active', useSimplified);
    el.btnToggleSimplifyDebts.setAttribute('aria-pressed', useSimplified ? 'true' : 'false');
    el.btnToggleSimplifyDebts.textContent = useSimplified ? '🔀 Simplify Debts: On' : '🔀 Simplify Debts: Off';
    el.btnToggleSimplifyDebts.style.display = Array.isArray(simplifiedSettlements) ? 'inline-flex' : 'none';
  }
  if (el.settlementsModeTitle) {
    el.settlementsModeTitle.textContent = useSimplified
      ? 'Simplified Group Balances'
      : 'Group Balances & Direct Settlements';
  }
  if (el.settlementsModeSubtitle) {
    el.settlementsModeSubtitle.textContent = useSimplified
      ? 'Tap any member to view pooled simplified settlements'
      : 'Tap any member to view exact debts & settle';
  }

  const allMembers =
    members && members.length > 0
      ? [...members]
      : Object.keys(balances || {}).map((id) => ({ id, name: memberMap[id] || id }));

  allMembers.sort((a, b) => {
    if (myMemberId) {
      if (a.id === myMemberId) return -1;
      if (b.id === myMemberId) return 1;
    }
    const diff = Math.abs(balances[b.id] || 0) - Math.abs(balances[a.id] || 0);
    if (Math.abs(diff) > 0.01) return diff;
    return (memberMap[a.id] || a.name || '').localeCompare(memberMap[b.id] || b.name || '');
  });

  const renderSig = JSON.stringify([
    useSimplified,
    myMemberId,
    balances,
    activeSettlements,
    allMembers.map((m) => `${m.id}:${memberMap[m.id] || m.name}`),
    (expenses || []).filter((e) => !e.deleted).map((e) => `${e.id}|${e.updated_hlc || e.hlc}|${e.amount}`),
  ]);

  if (el.settlementsListContainer.dataset.renderSig !== renderSig) {
    el.settlementsListContainer.dataset.renderSig = renderSig;

    if (allMembers.length === 0) {
      el.settlementsListContainer.innerHTML = `
        <div style="background: rgba(16, 185, 129, 0.08); border: 1px solid rgba(16, 185, 129, 0.25); border-radius: var(--radius-sm); padding: 14px; text-align: center; color: var(--primary); font-weight: 600; font-size: 0.9rem;">
          🎉 Everyone is all settled up!
        </div>
      `;
    } else {
      el.settlementsListContainer.innerHTML = allMembers
        .map((m, mIdx) => {
          const displayName = memberMap[m.id] || m.name || m.id;
          const net = balances[m.id] || 0;
          const isMe = Boolean(myMemberId && m.id === myMemberId);
          const isExpanded = state.expandedMemberIds.has(m.id);

          let netText = 'settled up';
          let netColor = 'var(--text-dim)';
          if (net > 0.01) {
            netText = `gets back ${formatMoney(net)}`;
            netColor = 'var(--primary)';
          } else if (net < -0.01) {
            netText = `owes ${formatMoney(Math.abs(net))}`;
            netColor = 'var(--rose)';
          }

          const related = activeSettlements
            .filter((s) => s.from === m.id || s.to === m.id)
            .sort((a, b) => {
              const aOut = a.from === m.id ? 1 : 0;
              const bOut = b.from === m.id ? 1 : 0;
              if (aOut !== bOut) return bOut - aOut;
              return (b.amount || 0) - (a.amount || 0);
            });

          const bodyHtml =
            related.length === 0
              ? `<div style="font-size: 0.82rem; color: var(--text-dim); padding: 4px 2px;">🎉 ${escapeHtml(displayName)} is settled up</div>`
              : related
                  .map((s, sIdx) => {
                    const fromName = memberMap[s.from] || s.from;
                    const toName = memberMap[s.to] || s.to;
                    const labelHtml =
                      s.from === m.id
                        ? `owes <strong>${escapeHtml(toName)}</strong>`
                        : `<strong>${escapeHtml(fromName)}</strong> owes ${isMe ? 'you' : escapeHtml(displayName)}`;

                    const breakdownId = `settle-breakdown-${mIdx}-${sIdx}`;
                    const breakdownKey = `${m.id}|${s.from}|${s.to}`;
                    const isBreakdownOpen = state.expandedBreakdownKeys.has(breakdownKey);
                    const breakdownInner = (!useSimplified && isBreakdownOpen)
                      ? buildSettlementBreakdownRowsHtml(s.from, s.to, expenses, memberMap)
                      : '';
                    const breakdownHtml = !useSimplified
                      ? `<div id="${breakdownId}" class="settlement-breakdown" data-populated="${isBreakdownOpen ? '1' : '0'}" style="display: ${isBreakdownOpen ? 'block' : 'none'}; margin-top: 8px; border-radius: 6px;">${breakdownInner}</div>`
                      : '';

                    return `
                      <div class="member-debt-row">
                        <div class="member-debt-main">
                          <div class="member-debt-info">
                            <div class="member-debt-text">${labelHtml}</div>
                            ${
                              !useSimplified
                                ? `<button type="button" class="btn-why-pill" aria-expanded="${isBreakdownOpen ? 'true' : 'false'}" data-breakdown-id="${escapeHtml(breakdownId)}" data-breakdown-key="${escapeHtml(breakdownKey)}" data-from-id="${escapeHtml(s.from)}" data-to-id="${escapeHtml(s.to)}">${isBreakdownOpen ? 'Hide ▴' : 'Why? ▾'}</button>`
                                : ''
                            }
                          </div>
                          <div class="member-debt-actions">
                            <span class="member-debt-amount">${formatMoney(s.amount)}</span>
                            <button type="button" class="btn btn-primary btn-sm btn-settle-row" data-settle-from="${escapeHtml(s.from)}" data-settle-to="${escapeHtml(s.to)}" data-settle-amt="${s.amount}" data-settle-from-name="${escapeHtml(fromName)}" data-settle-to-name="${escapeHtml(toName)}">Settle ₹</button>
                          </div>
                        </div>
                        ${breakdownHtml}
                      </div>
                    `;
                  })
                  .join('');

          return `
            <div id="member-balance-card-${m.id}" class="member-balance-card${isMe ? ' is-me' : ''}${isExpanded ? ' expanded' : ''}">
              <div class="member-balance-header" onclick="toggleMemberBalanceAccordion('${m.id}')">
                <div class="member-balance-left">
                  <div class="member-avatar">${escapeHtml((displayName || 'M')[0]).toUpperCase()}</div>
                  <div class="member-name">${escapeHtml(displayName)}</div>
                </div>
                <div class="member-balance-right">
                  <span class="member-net-badge" style="color: ${netColor};">${netText}</span>
                  <span class="member-chevron">▾</span>
                </div>
              </div>
              <div id="member-balance-body-${m.id}" class="member-balance-body" style="display: ${isExpanded ? 'block' : 'none'};">
                ${bodyHtml}
              </div>
            </div>
          `;
        })
        .join('');
    }
  }

  if (el.settlementsListContainer && !el.settlementsListContainer.dataset.delegatedBound) {
    el.settlementsListContainer.dataset.delegatedBound = '1';
    el.settlementsListContainer.addEventListener('click', (e) => {
      const whyBtn = e.target.closest('.btn-why-pill[data-breakdown-id]');
      if (whyBtn) {
        e.stopPropagation();
        toggleSettlementBreakdown(whyBtn.dataset.breakdownId || '', whyBtn.dataset.breakdownKey || '', whyBtn);
        return;
      }
      const settleBtn = e.target.closest('.btn-settle-row[data-settle-from]');
      if (settleBtn) {
        e.stopPropagation();
        promptSettleUp(
          settleBtn.dataset.settleFrom || '',
          settleBtn.dataset.settleTo || '',
          parseFloat(settleBtn.dataset.settleAmt) || 0,
          settleBtn.dataset.settleFromName || '',
          settleBtn.dataset.settleToName || ''
        );
      }
    });
  }

  if (el.balancesListContainer) {
    el.balancesListContainer.innerHTML = '';
  }

  renderCategoryBreakdown(expenses);
}

safeOn(el.btnToggleSimplifyDebts, 'click', () => {
  state.simplifyDebts = !state.simplifyDebts;
  try {
    localStorage.setItem('settlemint_simplify_debts', String(state.simplifyDebts));
  } catch (_) {}
  const data = state.currentGroupData;
  if (data) {
    renderBalancesAndSettlements(
      data.balances || {},
      data.settlements || [],
      data.members || [],
      data.expenses || [],
      data.simplifiedSettlements || null
    );
  }
});

function renderCategoryBreakdown(expenses) {
  const container = document.getElementById('category-breakdown-container');
  if (!container) return;
  const active = (expenses || []).filter((e) => !e.deleted && (e.category || '').toLowerCase() !== 'payment');
  if (active.length === 0) {
    container.innerHTML = '';
    return;
  }

  const nowMonth = new Date().toISOString().slice(0, 7);
  let monthSpend = 0;
  let grandTotal = 0;
  const catTotals = {};

  for (const e of active) {
    const amt = Number(e.amount) || 0;
    grandTotal += amt;
    if (e.date && String(e.date).startsWith(nowMonth)) {
      monthSpend += amt;
    }
    const cat = e.category || 'General';
    catTotals[cat] = (catTotals[cat] || 0) + amt;
  }

  const sortedCats = Object.entries(catTotals).sort((a, b) => b[1] - a[1]);
  container.innerHTML = `
    <div class="category-breakdown-card">
      <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 12px;">
        <h4 style="font-size: 0.92rem; margin: 0;">📊 Category Summary</h4>
        <span style="font-size: 0.76rem; color: var(--cyan); font-weight: 600;">This month: ${formatMoney(monthSpend)}</span>
      </div>
      ${sortedCats.map(([cat, amt]) => {
        const pct = grandTotal > 0 ? Math.min(100, Math.round((amt / grandTotal) * 100)) : 0;
        const icon = CATEGORY_ICONS[cat] || '🧾';
        return `
          <div class="cat-breakdown-row">
            <div class="cat-breakdown-meta">
              <span>${icon} ${escapeHtml(cat)}</span>
              <span style="font-weight: 700;">${formatMoney(amt)} (${pct}%)</span>
            </div>
            <div class="cat-bar-track"><div class="cat-bar-fill" style="width: ${pct}%;"></div></div>
          </div>
        `;
      }).join('')}
    </div>
  `;
}

function getCurrentYearMonth() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

function getExpenseYearMonth(exp) {
  const raw = String((exp && (exp.date || exp.timestamp)) || '').trim();
  const m = raw.match(/^(\d{4})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}`;
  if (raw) {
    const d = new Date(raw);
    if (!isNaN(d.getTime())) {
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    }
  }
  return '';
}

function shiftYearMonth(ym, deltaMonths) {
  const [yStr, mStr] = String(ym || getCurrentYearMonth()).split('-');
  const y = parseInt(yStr, 10) || new Date().getFullYear();
  const m = (parseInt(mStr, 10) || 1) - 1;
  const d = new Date(y, m + deltaMonths, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function formatMonthShort(ym, includeYear = false) {
  const [yStr, mStr] = String(ym || '').split('-');
  const mIdx = (parseInt(mStr, 10) || 1) - 1;
  const labels = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEPT', 'OCT', 'NOV', 'DEC'];
  const lbl = labels[mIdx] || 'MON';
  return includeYear && yStr ? `${lbl} '${yStr.slice(2)}` : lbl;
}

function formatMonthLongYear(ym) {
  const [yStr, mStr] = String(ym || getCurrentYearMonth()).split('-');
  const mIdx = (parseInt(mStr, 10) || 1) - 1;
  const names = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  return `${names[mIdx] || 'Month'} ${yStr}`;
}

function formatCompactCurrency(val) {
  const n = Number(val) || 0;
  if (n <= 0) return '₹0';
  if (n >= 100000) return `₹${(n / 100000).toFixed(1).replace(/\.0$/, '')}L`;
  if (n >= 1000) return `₹${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  return `₹${Math.round(n)}`;
}

let _monthlyAnalyticsCache = { key: '', value: null };

function buildGroupMonthlyAnalytics(expenses, members, myMemberId) {
  const list = expenses || [];
  const cacheKey = `${myMemberId || ''}|${list.length}|${list.map((e) => `${e.id}:${e.updated_hlc || e.hlc}:${e.amount}:${e.deleted ? 1 : 0}:${e.date}:${e.category}`).join(',')}`;
  if (_monthlyAnalyticsCache.key === cacheKey && _monthlyAnalyticsCache.value) {
    return _monthlyAnalyticsCache.value;
  }
  const monthMap = new Map();
  const nonDeleted = list.filter((e) => !e.deleted);
  let earliestYm = '';
  let latestYm = '';

  const ensureBucket = (ym) => {
    if (!monthMap.has(ym)) {
      monthMap.set(ym, {
        ym,
        totalSpend: 0,
        yourShare: 0,
        yourPaid: 0,
        totalSettled: 0,
        spendCount: 0,
        catTotals: {},
        memberPaid: {},
        memberShare: {},
        expenses: [],
        largestExp: null,
      });
    }
    return monthMap.get(ym);
  };

  for (const e of nonDeleted) {
    const ym = getExpenseYearMonth(e) || getCurrentYearMonth();
    if (!earliestYm || ym < earliestYm) earliestYm = ym;
    if (!latestYm || ym > latestYm) latestYm = ym;
    const bucket = ensureBucket(ym);

    const amt = Number(e.amount) || 0;
    const isPayment =
      (e.category || '').toLowerCase() === 'payment' ||
      (e.description || '').toLowerCase().startsWith('payment:');
    if (isPayment) {
      bucket.totalSettled += amt;
      continue;
    }

    bucket.spendCount += 1;
    bucket.totalSpend += amt;
    bucket.expenses.push(e);
    if (!bucket.largestExp || amt > (Number(bucket.largestExp.amount) || 0)) {
      bucket.largestExp = e;
    }

    const cat = e.category || 'General';
    bucket.catTotals[cat] = (bucket.catTotals[cat] || 0) + amt;

    const { paidMap, shareMap } = parseExpenseFlowsJS(e);
    for (const [mId, p] of Object.entries(paidMap)) {
      const v = Number(p) || 0;
      bucket.memberPaid[mId] = (bucket.memberPaid[mId] || 0) + v;
      if (myMemberId && mId === myMemberId) bucket.yourPaid += v;
    }
    for (const [mId, s] of Object.entries(shareMap)) {
      const v = Number(s) || 0;
      bucket.memberShare[mId] = (bucket.memberShare[mId] || 0) + v;
      if (myMemberId && mId === myMemberId) bucket.yourShare += v;
    }
  }

  const analyticsOut = { monthMap, earliestYm, latestYm };
  _monthlyAnalyticsCache = { key: cacheKey, value: analyticsOut };
  return analyticsOut;
}

function renderTotalMonthPickerModal() {
  const yearPillsEl = document.getElementById('total-picker-year-pills');
  const monthGridEl = document.getElementById('total-picker-month-grid');
  if (!yearPillsEl || !monthGridEl || !state.currentGroupData) return;

  const data = state.currentGroupData;
  const members = data.members || [];
  const myDeviceId = state.info && state.info.deviceId;
  const myMember = myDeviceId ? members.find((m) => m.device_id === myDeviceId) : null;
  const myMemberId = myMember ? myMember.id : null;
  const { monthMap, earliestYm, latestYm } = buildGroupMonthlyAnalytics(data.expenses || [], members, myMemberId);

  const curYear = new Date().getFullYear();
  const minYear = earliestYm ? Math.min(curYear, parseInt(earliestYm.slice(0, 4), 10) || curYear) : curYear;
  const maxYear = latestYm ? Math.max(curYear, parseInt(latestYm.slice(0, 4), 10) || curYear) : curYear;
  if (!state.totalPickerYear || state.totalPickerYear < minYear || state.totalPickerYear > maxYear) {
    state.totalPickerYear = state.totalSelectedYearMonth
      ? (parseInt(state.totalSelectedYearMonth.slice(0, 4), 10) || curYear)
      : curYear;
  }

  const years = [];
  for (let y = minYear; y <= maxYear; y++) years.push(y);
  yearPillsEl.innerHTML = years
    .map((y) => `<button type="button" class="cal-year-pill ${y === state.totalPickerYear ? 'active' : ''}" data-cal-year="${y}">${y}</button>`)
    .join('');

  const shortMonths = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  monthGridEl.innerHTML = shortMonths
    .map((mName, idx) => {
      const ym = `${state.totalPickerYear}-${String(idx + 1).padStart(2, '0')}`;
      const bucket = monthMap.get(ym);
      const spend = bucket ? Math.round(bucket.totalSpend * 100) / 100 : 0;
      const isSelected = state.totalPeriodMode === 'MONTH' && state.totalSelectedYearMonth === ym;
      return `
        <button type="button" class="cal-month-cell ${spend > 0 ? 'has-data' : ''} ${isSelected ? 'active' : ''}" data-cal-ym="${ym}">
          <span class="cal-month-name">${mName}</span>
          <span class="cal-month-amt">${spend > 0 ? formatCompactCurrency(spend) : '—'}</span>
        </button>
      `;
    })
    .join('');
}

function openTotalMonthPickerModal() {
  const curYear = new Date().getFullYear();
  state.totalPickerYear = state.totalSelectedYearMonth
    ? (parseInt(state.totalSelectedYearMonth.slice(0, 4), 10) || curYear)
    : curYear;
  renderTotalMonthPickerModal();
  openModal('modal-total-month-picker');
}

function openMonthBillsModal(ym) {
  const titleEl = document.getElementById('month-bills-modal-title');
  const summaryEl = document.getElementById('month-bills-summary-row');
  const listEl = document.getElementById('month-bills-list');
  if (!titleEl || !summaryEl || !listEl || !state.currentGroupData) return;

  const data = state.currentGroupData;
  const members = data.members || [];
  const memberMap = buildDisambiguatedMemberMap(members);
  const myDeviceId = state.info && state.info.deviceId;
  const myMember = myDeviceId ? members.find((m) => m.device_id === myDeviceId) : null;
  const myMemberId = myMember ? myMember.id : null;

  const { monthMap } = buildGroupMonthlyAnalytics(data.expenses || [], members, myMemberId);
  const bucket = monthMap.get(ym);
  const spend = bucket ? Math.round(bucket.totalSpend * 100) / 100 : 0;
  const share = bucket ? Math.round(bucket.yourShare * 100) / 100 : 0;
  const bills = bucket ? [...bucket.expenses] : [];

  bills.sort((a, b) => {
    const da = String(a.date || a.timestamp || '');
    const db = String(b.date || b.timestamp || '');
    return db.localeCompare(da);
  });

  const periodTitle = formatMonthLongYear(ym);
  titleEl.textContent = `🧾 ${periodTitle} Bills`;
  summaryEl.innerHTML = `
    <div class="month-bill-pill">
      <div class="month-bill-pill-label">Total spent</div>
      <div class="month-bill-pill-val">${formatMoney(spend)}</div>
    </div>
    <div class="month-bill-pill">
      <div class="month-bill-pill-label">Your share</div>
      <div class="month-bill-pill-val">${formatMoney(share)}</div>
    </div>
    <div class="month-bill-pill" style="flex: 0.7 1 70px;">
      <div class="month-bill-pill-label">Bills</div>
      <div class="month-bill-pill-val">${bills.length}</div>
    </div>
  `;

  if (bills.length === 0) {
    listEl.innerHTML = `
      <div class="empty-state" style="padding: 24px 12px;">
        <div class="empty-state-icon" style="font-size: 2.2rem;">📭</div>
        <h3 style="font-size: 1rem;">No Bills in ${escapeHtml(periodTitle)}</h3>
        <p style="font-size: 0.82rem; margin-bottom: 0;">No expenses were recorded for this month.</p>
      </div>
    `;
  } else {
    listEl.innerHTML = bills
      .map((e) => {
        const cat = e.category || 'General';
        const icon = CATEGORY_ICONS[cat] || '🧾';
        const dLabel = e.date ? formatDate(e.date) : '';
        let paidByName = '';
        if (typeof e.paid_by === 'string' && e.paid_by.startsWith('[')) {
          paidByName = 'Multiple people';
        } else if (e.paid_by) {
          paidByName = memberMap[e.paid_by] || '';
        }
        const metaParts = [cat];
        if (paidByName) metaParts.push(`Paid by ${paidByName}`);
        if (dLabel) metaParts.push(dLabel);
        return `
          <div class="recurring-row-card" data-month-bill-id="${escapeHtml(e.id)}" style="cursor: pointer;">
            <div style="display: flex; align-items: center; gap: 10px; min-width: 0;">
              <span style="font-size: 1.08rem; flex-shrink: 0;">${icon}</span>
              <div style="min-width: 0;">
                <div style="font-size: 0.88rem; font-weight: 700; overflow-wrap: anywhere;">${escapeHtml(e.description || 'Expense')}</div>
                <div style="font-size: 0.72rem; color: var(--text-muted);">${escapeHtml(metaParts.join(' • '))}</div>
              </div>
            </div>
            <span style="font-size: 0.9rem; font-weight: 700; color: var(--text); white-space: nowrap; font-variant-numeric: tabular-nums;">${formatMoney(e.amount)}</span>
          </div>
        `;
      })
      .join('');
  }

  if (!listEl.dataset.delegatedBound) {
    listEl.dataset.delegatedBound = '1';
    listEl.addEventListener('click', (ev) => {
      const row = ev.target.closest('[data-month-bill-id]');
      if (!row || !row.dataset.monthBillId) return;
      closeModal('modal-month-bills');
      openEditExpenseModal(row.dataset.monthBillId);
    });
  }

  listEl.scrollTop = 0;
  openModal('modal-month-bills');
}

(function bindTotalPickerModalEvents() {
  const yearPillsEl = document.getElementById('total-picker-year-pills');
  const monthGridEl = document.getElementById('total-picker-month-grid');
  const prevYearBtn = document.getElementById('btn-total-picker-prev-year');
  const nextYearBtn = document.getElementById('btn-total-picker-next-year');
  const allTimeBtn = document.getElementById('btn-total-picker-all-time');

  if (yearPillsEl) {
    yearPillsEl.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-cal-year]');
      if (!btn) return;
      state.totalPickerYear = parseInt(btn.dataset.calYear, 10);
      renderTotalMonthPickerModal();
    });
  }
  if (prevYearBtn) {
    prevYearBtn.addEventListener('click', () => {
      state.totalPickerYear = (state.totalPickerYear || new Date().getFullYear()) - 1;
      renderTotalMonthPickerModal();
    });
  }
  if (nextYearBtn) {
    nextYearBtn.addEventListener('click', () => {
      state.totalPickerYear = (state.totalPickerYear || new Date().getFullYear()) + 1;
      renderTotalMonthPickerModal();
    });
  }
  if (monthGridEl) {
    monthGridEl.addEventListener('click', (e) => {
      const cell = e.target.closest('[data-cal-ym]');
      if (!cell || !state.currentGroupData) return;
      state.totalPeriodMode = 'MONTH';
      state.totalSelectedYearMonth = cell.dataset.calYm;
      closeModal('modal-total-month-picker');
      triggerHaptic();
      renderTotalTab(
        state.currentGroupData.expenses || [],
        state.currentGroupData.members || [],
        state.currentGroupData.balances || {}
      );
    });
  }
  if (allTimeBtn) {
    allTimeBtn.addEventListener('click', () => {
      if (!state.currentGroupData) return;
      state.totalPeriodMode = 'ALL';
      closeModal('modal-total-month-picker');
      triggerHaptic();
      renderTotalTab(
        state.currentGroupData.expenses || [],
        state.currentGroupData.members || [],
        state.currentGroupData.balances || {}
      );
    });
  }
})();

function renderTotalTab(expenses, members, balances) {
  const container = el.totalTabContainer || document.getElementById('total-tab-container');
  if (!container) return;

  const groupName = (state.currentGroupData && state.currentGroupData.group && state.currentGroupData.group.name) || 'Group';
  const memberMap = buildDisambiguatedMemberMap(members || []);
  const myDeviceId = state.info && state.info.deviceId;
  const myMember = myDeviceId ? (members || []).find((m) => m.device_id === myDeviceId) : null;
  const myMemberId = myMember ? myMember.id : null;

  const currentYm = getCurrentYearMonth();
  if (!state.totalSelectedYearMonth) {
    state.totalSelectedYearMonth = currentYm;
  }

  const totalSig = `${groupName}|${state.totalPeriodMode}|${state.totalSelectedYearMonth}|${myMemberId || ''}|${(members || []).length}|${(expenses || []).map((e) => `${e.id}:${e.updated_hlc || e.hlc}:${e.amount}:${e.deleted ? 1 : 0}:${e.date}:${e.category}`).join(',')}`;
  if (container.dataset.renderSig === totalSig) {
    return;
  }
  container.dataset.renderSig = totalSig;

  const { monthMap, earliestYm, latestYm } = buildGroupMonthlyAnalytics(expenses, members, myMemberId);
  const maxNavigableYm = (latestYm && latestYm > currentYm) ? latestYm : currentYm;
  const selYm = state.totalSelectedYearMonth;
  const isAllMode = state.totalPeriodMode === 'ALL';

  // Build months shown in the vertical bar chart
  const barMonths = [];
  if (isAllMode) {
    const startYm = earliestYm && earliestYm < shiftYearMonth(maxNavigableYm, -2)
      ? earliestYm
      : shiftYearMonth(maxNavigableYm, -2);
    let cursor = startYm;
    let guard = 0;
    while (cursor <= maxNavigableYm && guard < 120) {
      barMonths.push(cursor);
      cursor = shiftYearMonth(cursor, 1);
      guard++;
    }
  } else {
    barMonths.push(shiftYearMonth(selYm, -2), shiftYearMonth(selYm, -1), selYm);
  }

  // Aggregate metrics for active selection (selected month OR all time)
  let totalSpend = 0;
  let yourShare = 0;
  let yourPaid = 0;
  let totalSettled = 0;
  let largestExp = null;
  const spendExpenses = [];
  const catTotals = {};
  const memberPaid = {};
  const memberShare = {};
  (members || []).forEach((m) => {
    memberPaid[m.id] = 0;
    memberShare[m.id] = 0;
  });

  const activeBuckets = isAllMode
    ? Array.from(monthMap.values())
    : (monthMap.get(selYm) ? [monthMap.get(selYm)] : []);

  for (const b of activeBuckets) {
    totalSpend += b.totalSpend;
    yourShare += b.yourShare;
    yourPaid += b.yourPaid;
    totalSettled += b.totalSettled;
    spendExpenses.push(...b.expenses);
    if (b.largestExp && (!largestExp || Number(b.largestExp.amount) > Number(largestExp.amount))) {
      largestExp = b.largestExp;
    }
    for (const [cat, val] of Object.entries(b.catTotals)) {
      catTotals[cat] = (catTotals[cat] || 0) + val;
    }
    for (const [mId, val] of Object.entries(b.memberPaid)) {
      memberPaid[mId] = (memberPaid[mId] || 0) + val;
    }
    for (const [mId, val] of Object.entries(b.memberShare)) {
      memberShare[mId] = (memberShare[mId] || 0) + val;
    }
  }

  totalSpend = Math.round(totalSpend * 100) / 100;
  yourShare = Math.round(yourShare * 100) / 100;
  yourPaid = Math.round(yourPaid * 100) / 100;
  totalSettled = Math.round(totalSettled * 100) / 100;
  const sharePct = totalSpend > 0 ? Math.round((yourShare / totalSpend) * 100) : 0;

  let maxBarSpend = 0;
  for (const ym of barMonths) {
    const sp = monthMap.get(ym)?.totalSpend || 0;
    if (sp > maxBarSpend) maxBarSpend = sp;
  }

  const firstBarYear = barMonths[0] ? barMonths[0].slice(0, 4) : '';
  const multiYearInBars = barMonths.some((ym) => ym.slice(0, 4) !== firstBarYear);

  const barsHtml = barMonths
    .map((ym) => {
      const b = monthMap.get(ym);
      const sp = b ? b.totalSpend : 0;
      const sh = b ? b.yourShare : 0;
      const outerPx = (maxBarSpend > 0 && sp > 0) ? Math.max(14, Math.round((sp / maxBarSpend) * 144)) : 0;
      const innerPx = (sp > 0 && sh > 0) ? Math.min(outerPx, Math.max(8, Math.round((sh / sp) * outerPx))) : 0;
      const isSelectedBar = (!isAllMode && ym === selYm) || (isAllMode && ym === maxNavigableYm);
      const amtHint = sp > 0 ? formatCompactCurrency(sp) : '';
      return `
        <button type="button" class="total-bar-col ${isSelectedBar ? 'active' : ''}" data-total-bar-ym="${escapeHtml(ym)}">
          <span class="total-bar-amt">${escapeHtml(amtHint)}</span>
          <div class="total-bar-track-vert">
            <div class="total-bar-outer" style="height: ${outerPx}px;">
              <div class="total-bar-inner" style="height: ${innerPx}px;"></div>
            </div>
          </div>
          <span class="total-bar-label">${escapeHtml(formatMonthShort(ym, multiYearInBars))}</span>
        </button>
      `;
    })
    .join('');

  const periodHeading = isAllMode
    ? 'All time group spending'
    : `${formatMonthLongYear(selYm)} group spending`;

  const sortedCats = Object.entries(catTotals).sort((a, b) => b[1] - a[1]);
  const catRowsHtml = sortedCats
    .map(([cat, amt]) => {
      const pct = totalSpend > 0 ? Math.min(100, Math.round((amt / totalSpend) * 100)) : 0;
      const icon = CATEGORY_ICONS[cat] || '🧾';
      return `
        <div class="cat-breakdown-row">
          <div class="cat-breakdown-meta">
            <span>${icon} ${escapeHtml(cat)}</span>
            <span style="font-weight: 700;">${formatMoney(amt)} (${pct}%)</span>
          </div>
          <div class="cat-bar-track"><div class="cat-bar-fill" style="width: ${pct}%;"></div></div>
        </div>
      `;
    })
    .join('');

  const sortedMembers = [...(members || [])].sort((a, b) => (memberShare[b.id] || 0) - (memberShare[a.id] || 0));
  const memberRowsHtml = sortedMembers
    .map((m) => {
      const name = memberMap[m.id] || m.name;
      const paid = Math.round((memberPaid[m.id] || 0) * 100) / 100;
      const share = Math.round((memberShare[m.id] || 0) * 100) / 100;
      const net = Math.round((paid - share) * 100) / 100;
      const memPct = totalSpend > 0 ? Math.min(100, Math.round((share / totalSpend) * 100)) : 0;
      let netColor = 'var(--text-dim)';
      let netTxt = 'Settled';
      if (net > 0.01) {
        netColor = 'var(--primary)';
        netTxt = `+${formatMoney(net)}`;
      } else if (net < -0.01) {
        netColor = 'var(--rose)';
        netTxt = `-${formatMoney(Math.abs(net))}`;
      }
      return `
        <div class="total-member-row">
          <div class="total-member-top">
            <span>${escapeHtml(name)}</span>
            <span style="color: ${netColor}; font-variant-numeric: tabular-nums;">${netTxt}</span>
          </div>
          <div class="total-member-meta">
            <span>Paid: ${formatMoney(paid)}</span>
            <span>Share: ${formatMoney(share)} (${memPct}%)</span>
          </div>
          <div class="cat-bar-track"><div class="cat-bar-fill" style="width: ${memPct}%;"></div></div>
        </div>
      `;
    })
    .join('');

  const nextDisabled = isAllMode || selYm >= maxNavigableYm;
  const dockMonthLabel = isAllMode ? formatMonthLongYear(maxNavigableYm) : formatMonthLongYear(selYm);

  container.innerHTML = `
    <div class="total-swipe-body" data-total-swipe-body="1">
    <div class="total-spend-hero">
      <div class="total-spend-group-title">${escapeHtml(groupName)}</div>
      <div class="total-spend-period-sub">${escapeHtml(periodHeading)}</div>
    </div>

    <div class="total-barchart-card">
      <div class="total-barchart-stage">
        <div class="total-barchart-grid">
          <div class="total-grid-line"></div>
          <div class="total-grid-line"></div>
          <div class="total-grid-line"></div>
          <div class="total-grid-line baseline"></div>
        </div>
        <div class="total-bars-scroll ${barMonths.length > 3 ? 'scrollable-history' : ''}" id="total-bars-scroll">
          ${barsHtml}
        </div>
      </div>
    </div>

    <div class="total-metrics-clean">
      <div>
        <div class="total-metric-block-label">Total spent</div>
        <div class="total-metric-val-row">
          <span class="total-metric-pill-dot spent"></span>
          <span class="total-metric-amount">${formatMoney(totalSpend)}</span>
        </div>
        <div class="total-metric-sub">${spendExpenses.length} ${spendExpenses.length === 1 ? 'expense' : 'expenses'}${totalSettled > 0 ? ` • Settled payments: ${formatMoney(totalSettled)}` : ''}</div>
      </div>

      <div>
        <div class="total-metric-block-label">Your share</div>
        <div class="total-metric-val-row">
          <span class="total-metric-pill-dot share"></span>
          <span class="total-metric-amount">${formatMoney(yourShare)}</span>
        </div>
        <div class="total-metric-sub">${sharePct}% of total group spending${myMemberId ? ` • You paid ${formatMoney(yourPaid)}` : ''}</div>
      </div>
    </div>

    ${sortedCats.length > 0 ? `
      <div class="category-breakdown-card" style="margin-top: 0; margin-bottom: 14px;">
        <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 12px;">
          <h4 style="font-size: 0.92rem; margin: 0;">📊 Category Breakdown</h4>
          ${largestExp ? `<span style="font-size: 0.72rem; color: var(--text-dim);">Top: ${escapeHtml(largestExp.description)} (${formatMoney(largestExp.amount)})</span>` : ''}
        </div>
        ${catRowsHtml}
      </div>
    ` : ''}

    ${sortedMembers.length > 0 && spendExpenses.length > 0 ? `
      <div class="category-breakdown-card" style="margin-top: 0; margin-bottom: 14px;">
        <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 10px;">
          <h4 style="font-size: 0.92rem; margin: 0;">👥 Member Spend &amp; Share</h4>
        </div>
        ${memberRowsHtml}
      </div>
    ` : ''}
    </div>

    <div class="total-floating-dock" data-no-swipe="true">
      <button type="button" class="total-dock-alltime ${isAllMode ? 'active' : ''}" id="btn-total-all-time">All time</button>
      <div class="total-dock-pager ${isAllMode ? 'all-mode' : ''}">
        <button type="button" class="total-dock-arrow" id="btn-total-prev-month" aria-label="Previous month">‹</button>
        <button type="button" class="total-dock-month-btn" id="btn-total-open-picker">${escapeHtml(dockMonthLabel)} ▾</button>
        <button type="button" class="total-dock-arrow" id="btn-total-next-month" ${nextDisabled ? 'disabled' : ''} aria-label="Next month">›</button>
      </div>
    </div>
  `;

  if (barMonths.length > 3) {
    const scrollEl = document.getElementById('total-bars-scroll');
    if (scrollEl) scrollEl.scrollLeft = scrollEl.scrollWidth;
  }

  if (!container.dataset.barClickBound) {
    container.dataset.barClickBound = '1';
    container.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-total-bar-ym]');
      if (!btn || !state.currentGroupData) return;
      const clickedYm = btn.dataset.totalBarYm;
      if (!clickedYm) return;
      triggerHaptic();
      state.totalPeriodMode = 'MONTH';
      state.totalSelectedYearMonth = clickedYm;
      renderTotalTab(
        state.currentGroupData.expenses || [],
        state.currentGroupData.members || [],
        state.currentGroupData.balances || {}
      );
      openMonthBillsModal(clickedYm);
    });
  }

  const btnAll = document.getElementById('btn-total-all-time');
  const btnPrev = document.getElementById('btn-total-prev-month');
  const btnNext = document.getElementById('btn-total-next-month');
  const btnPicker = document.getElementById('btn-total-open-picker');

  if (btnAll) {
    btnAll.addEventListener('click', () => {
      triggerHaptic();
      if (state.totalPeriodMode === 'ALL') {
        state.totalPeriodMode = 'MONTH';
        state.totalSelectedYearMonth = maxNavigableYm;
      } else {
        state.totalPeriodMode = 'ALL';
      }
      renderTotalTab(expenses, members, balances);
    });
  }
  if (btnPrev) {
    btnPrev.addEventListener('click', () => {
      triggerHaptic();
      if (state.totalPeriodMode === 'ALL') {
        state.totalPeriodMode = 'MONTH';
        state.totalSelectedYearMonth = shiftYearMonth(maxNavigableYm, -1);
      } else {
        state.totalSelectedYearMonth = shiftYearMonth(selYm, -1);
      }
      renderTotalTab(expenses, members, balances);
    });
  }
  if (btnNext) {
    btnNext.addEventListener('click', () => {
      if (nextDisabled) return;
      triggerHaptic();
      const nextYm = shiftYearMonth(selYm, 1);
      state.totalPeriodMode = 'MONTH';
      state.totalSelectedYearMonth = nextYm > maxNavigableYm ? maxNavigableYm : nextYm;
      renderTotalTab(expenses, members, balances);
    });
  }
  if (btnPicker) {
    btnPicker.addEventListener('click', () => {
      triggerHaptic();
      openTotalMonthPickerModal();
    });
  }
}

async function loadRecurringExpenses(groupId) {
  const container = document.getElementById('recurring-expenses-container');
  if (!container || !groupId) return;
  const list = await fetchApi(`/api/groups/${groupId}/recurring`);
  if (!Array.isArray(list) || list.length === 0) {
    container.innerHTML = '';
    return;
  }
  container.innerHTML = `
    <div class="category-breakdown-card" style="margin-top: 0;">
      <h4 style="font-size: 0.92rem; margin-bottom: 10px;">🔁 Scheduled Recurring Bills</h4>
      ${list.map((r) => `
        <div class="recurring-row-card">
          <div style="min-width: 0;">
            <div style="font-size: 0.88rem; font-weight: 700;">${escapeHtml(r.description)} • ${formatMoney(r.amount)}</div>
            <div style="font-size: 0.75rem; color: var(--text-muted);">${r.frequency === 'WEEKLY' ? 'Weekly' : 'Monthly'} • Next: ${formatDate(r.next_due_date)}</div>
          </div>
          <button type="button" class="btn btn-secondary btn-sm btn-del-recurring" data-rec-id="${escapeHtml(r.id)}" data-group-id="${escapeHtml(groupId)}" style="color: var(--rose); padding: 4px 8px;">✕</button>
        </div>
      `).join('')}
    </div>
  `;
  if (!container.dataset.delegatedBound) {
    container.dataset.delegatedBound = '1';
    container.addEventListener('click', (e) => {
      const btn = e.target.closest('.btn-del-recurring');
      if (btn) {
        deleteRecurringSchedule(btn.dataset.recId || '', btn.dataset.groupId || '');
      }
    });
  }
}

window.deleteRecurringSchedule = async function(recId, groupId) {
  await fetchApi(`/api/recurring/${recId}`, { method: 'DELETE' });
  showToast('Recurring schedule removed');
  loadRecurringExpenses(groupId);
};

window.shareExpenseToChat = async function(expenseId) {
  const data = state.currentGroupData;
  if (!data || !data.expenses || !state.activeGroupId) return;
  const exp = data.expenses.find((e) => e.id === expenseId);
  if (!exp) return;
  const icon = CATEGORY_ICONS[exp.category] || '🧾';
  const msgText = `${icon} ${exp.description}: ${formatMoney(exp.amount)} (${exp.category || 'General'}${exp.date ? ', ' + formatDate(exp.date) : ''})`;
  await fetchApi(`/api/groups/${state.activeGroupId}/messages`, {
    method: 'POST',
    body: JSON.stringify({ text: msgText }),
  });
  triggerHaptic();
  showToast('Shared expense to Group Chat!');
  refreshUnreadBadges();
};

function renderMembersList(members, groupId) {
  const myDeviceId = state.info && state.info.deviceId;
  const myDevName = state.info && state.info.deviceName;
  const peers = (state.info && state.info.peers) || [];
  const activeGrp = (state.currentGroupData && state.currentGroupData.group && state.currentGroupData.group.id === groupId)
    ? state.currentGroupData.group
    : (state.groups || []).find((g) => g.id === groupId);
  const createdBy = (activeGrp && activeGrp.created_by) ? activeGrp.created_by : '';
  const isOwner = Boolean(myDeviceId && createdBy && createdBy === myDeviceId);

  const memSig = `${groupId}|${createdBy}|${myDeviceId || ''}|${myDevName || ''}|${(members || []).map((m) => `${m.id}:${m.device_id}:${m.name}`).join(',')}|${peers.map((p) => `${p.deviceId}:${p.name}:${Boolean(p.isOnline)}:${Boolean(p.isCloudOnline)}`).join(',')}`;
  if (el.membersListContainer && el.membersListContainer.dataset.renderSig === memSig) {
    return;
  }
  if (el.membersListContainer) el.membersListContainer.dataset.renderSig = memSig;
  const nameCounts = {};
  for (const m of members) {
    const isMe = myDeviceId && m.device_id === myDeviceId;
    const base = (isMe && myDevName ? myDevName : (m.name || 'Member')).trim().toLowerCase();
    nameCounts[base] = (nameCounts[base] || 0) + 1;
  }
  el.membersListContainer.innerHTML = members
    .map(
      (m) => {
        const isMe = myDeviceId && m.device_id === myDeviceId;
        const isGroupOwner = Boolean(createdBy && m.device_id === createdBy);
        const baseName = isMe && myDevName ? myDevName : m.name;
        const isDup = (nameCounts[(baseName || '').trim().toLowerCase()] || 0) > 1;
        const displayName = (!isMe && isDup && m.device_id) ? `${baseName} • ${m.device_id.slice(0, 4)}` : baseName;
        const isGuestSlot = !isMe && Boolean(m.device_id && m.device_id.startsWith('offline_'));
        const isPlaceholder = !isMe && (!m.device_id || m.device_id.startsWith('dev_') || isGuestSlot);
        const matchedPeer = !isMe && m.device_id ? peers.find((p) => p.deviceId === m.device_id) : null;
        const peerFlags = getPeerPresenceInfo(matchedPeer);
        const onlinePill = peerFlags.isOnline
          ? `<span class="peer-tech-badge cloud-online" style="margin-left: 6px;">🟢 Online</span>`
          : (peerFlags.isCloud ? `<span class="peer-tech-badge cloud-offline" style="margin-left: 6px;">⚪ Offline</span>` : '');
        const ownerBadge = isGroupOwner ? '<span class="member-owner-badge">👑 Owner</span>' : '';
        const guestBadge = isGuestSlot ? '<span class="guest-member-badge">Guest</span>' : '';
        const slotLabel = isGuestSlot ? ' • guest' : (isPlaceholder ? ' • offline slot' : '');
        const actionBtns = [];
        if (isPlaceholder) {
          actionBtns.push(`<button type="button" class="btn btn-secondary btn-sm btn-claim-member" data-group-id="${escapeHtml(groupId)}" data-member-id="${escapeHtml(m.id)}" data-member-name="${escapeHtml(m.name)}" style="font-size: 0.72rem; padding: 4px 8px;">🔗 This is me</button>`);
        }
        if (isOwner && !isMe) {
          actionBtns.push(`<button type="button" class="btn btn-secondary btn-sm btn-remove-member" data-group-id="${escapeHtml(groupId)}" data-member-id="${escapeHtml(m.id)}" data-member-name="${escapeHtml(m.name)}">Remove</button>`);
        }
        return `
    <div class="member-item" style="justify-content: space-between; gap: 10px;">
      <div style="display: flex; align-items: center; gap: 12px; min-width: 0;">
        <div class="member-avatar">${escapeHtml((displayName || 'M')[0]).toUpperCase()}</div>
        <div style="min-width: 0;">
          <div class="member-name">${escapeHtml(displayName)} ${isMe ? '<span style="font-size:0.75rem; color:var(--primary); font-weight:700;">(You)</span>' : ''}${ownerBadge}${guestBadge}${onlinePill}</div>
          <div style="font-size: 0.75rem; color: var(--text-dim); font-family: monospace;">Device: ${(m.device_id || 'local').slice(0, 8)}${slotLabel}</div>
        </div>
      </div>
      ${actionBtns.length > 0 ? `<div style="display: flex; align-items: center; gap: 6px; flex-shrink: 0; flex-wrap: wrap; justify-content: flex-end;">${actionBtns.join('')}</div>` : ''}
    </div>
  `;
      }
    )
    .join('');

  if (!el.membersListContainer.dataset.delegatedBound) {
    el.membersListContainer.dataset.delegatedBound = '1';
    el.membersListContainer.addEventListener('click', (e) => {
      const remBtn = e.target.closest('.btn-remove-member');
      if (remBtn) {
        removeMemberFromGroup(remBtn.dataset.groupId || '', remBtn.dataset.memberId || '', remBtn.dataset.memberName || '');
        return;
      }
      const btn = e.target.closest('.btn-claim-member');
      if (btn) {
        claimExistingMember(btn.dataset.groupId || '', btn.dataset.memberId || '', btn.dataset.memberName || '');
      }
    });
  }

  // Discovered nearby friends to invite to group
  const nearbyContainer = document.getElementById('group-nearby-invite-list');
  if (nearbyContainer) {
    const peers = (state.info && state.info.peers) || [];
    const existingDeviceIds = new Set(members.map((m) => m.device_id));
    const nonMembers = peers.filter((p) => p.deviceId && !existingDeviceIds.has(p.deviceId));

    if (nonMembers.length === 0) {
      nearbyContainer.innerHTML = `
        <div style="font-size: 0.82rem; color: var(--text-dim); text-align: center; padding: 12px; background: rgba(0,0,0,0.2); border-radius: 8px;">
          ${peers.length > 0 ? '🎉 All nearby discovered friends are already members of this group!' : 'No new nearby friends discovered. Ensure Splitwise P2P is open on nearby devices.'}
        </div>
      `;
    } else {
      nearbyContainer.innerHTML = nonMembers.map((p) => {
        const pName = p.name || 'Nearby Friend';
        const initial = (pName[0] || '👤').toUpperCase();
        return `
          <div style="display: flex; align-items: center; justify-content: space-between; padding: 8px 12px; background: var(--bg-card); border: 1px solid var(--border); border-radius: var(--radius-sm); margin-bottom: 6px;">
            <div style="display: flex; align-items: center; gap: 10px;">
              <div class="group-avatar" style="width: 32px; height: 32px; font-size: 0.85rem; border-radius: 8px;">${escapeHtml(initial)}</div>
              <div>
                <div style="font-weight: 600; font-size: 0.9rem;">${escapeHtml(pName)}</div>
                <div style="font-size: 0.72rem; color: var(--text-dim);">${escapeHtml(p.type || 'Quick Share')}</div>
              </div>
            </div>
            <button class="btn btn-primary btn-sm btn-invite-peer" data-group-id="${escapeHtml(groupId)}" data-peer-device-id="${escapeHtml(p.deviceId || '')}" data-peer-name="${escapeHtml(pName)}">
              ➕ Add to Group
            </button>
          </div>
        `;
      }).join('');
    }
    if (!nearbyContainer.dataset.delegatedBound) {
      nearbyContainer.dataset.delegatedBound = '1';
      nearbyContainer.addEventListener('click', (e) => {
        const btn = e.target.closest('.btn-invite-peer');
        if (btn) {
          sendInviteToPeer(btn.dataset.groupId || '', btn.dataset.peerDeviceId || '', btn.dataset.peerName || '');
        }
      });
    }
  }
}

window.claimExistingMember = async function(groupId, memberId, memberName) {
  const confirmed = confirm(`Link your device to "${memberName}"?\n\nAll past expenses and balances recorded under "${memberName}" will belong to you!`);
  if (!confirmed) return;

  const myName = (state.info && state.info.deviceName) || memberName;
  const res = await fetchApi(`/api/groups/${groupId}/claim-member`, {
    method: 'POST',
    body: JSON.stringify({ memberId, name: myName }),
  });

  if (res && res.success) {
    showToast(`Linked as "${myName}"!`);
    await loadGroupDetail(groupId, false);
    await refreshData();
  } else {
    showToast((res && res.error) || 'Could not claim member slot');
  }
};

window.sendInviteToPeer = async function(groupId, targetDeviceId, peerName) {
  const group = state.currentGroupData && state.currentGroupData.group;
  const groupName = group ? group.name : 'Group';

  await fetchApi(`/api/groups/${groupId}/invite`, {
    method: 'POST',
    body: JSON.stringify({ groupName, targetDeviceId }),
  });
  showToast(`Invitation sent to ${peerName}!`);
};

function buildRemoteInviteLink(group) {
  if (!group) return '';
  let link = `splitwise://join?gid=${group.id}&name=${encodeURIComponent(group.name)}`;
  if (state.cloudConfig && state.cloudConfig.enabled && state.cloudConfig.url && state.cloudConfig.anonKey) {
    const cloudQs = getCompactCloudParams(state.cloudConfig.url, state.cloudConfig.anonKey);
    if (cloudQs) link += `&${cloudQs}`;
  }
  return link;
}

function generateQrSvgMarkup(text) {
  if (isNativeApp && window.AndroidBridge && typeof window.AndroidBridge.generateQrSvg === 'function') {
    const svg = window.AndroidBridge.generateQrSvg(text);
    if (svg && svg.startsWith('<svg')) return svg;
  }
  return window.toSvg ? window.toSvg(text) : '';
}

function getCompactCloudParams(url, anonKey) {
  if (!url || !anonKey) return '';
  const m = String(url).trim().match(/^https:\/\/([a-z0-9-]+)\.supabase\.co\/?$/i);
  const uVal = m ? m[1] : String(url).trim();
  return `u=${encodeURIComponent(uVal)}&k=${encodeURIComponent(String(anonKey).trim())}`;
}

function buildCloudShareLink(url, anonKey) {
  const qs = getCompactCloudParams(url, anonKey);
  return qs ? `splitwise://c?${qs}` : '';
}

function openCloudConfigQrModal() {
  if (!state.cloudConfig || !state.cloudConfig.url || !state.cloudConfig.anonKey) {
    showToast('Connect Supabase first before sharing QR');
    return;
  }
  const link = buildCloudShareLink(state.cloudConfig.url, state.cloudConfig.anonKey);
  const svg = generateQrSvgMarkup(link);
  if (el.modalCloudQrDisplay) el.modalCloudQrDisplay.innerHTML = svg;
  if (el.modalCloudQrSubtext) {
    if (state.cloudConfig.configuredViaQr) {
      const fp = state.cloudConfig.keyFingerprint ? ` • Key ID: ${state.cloudConfig.keyFingerprint}` : '';
      el.modalCloudQrSubtext.textContent = `🔒 Protected Cloud Config${fp}`;
    } else {
      const cleanHost = state.cloudConfig.url.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
      el.modalCloudQrSubtext.textContent = `☁️ ${cleanHost}`;
    }
  }
  openModal('modal-cloud-qr');
}

function renderGroupQrCode(group) {
  const primaryIp = state.info && state.info.localIPs ? state.info.localIPs[0] : window.location.hostname;
  const port = state.info && state.info.httpsPort ? state.info.httpsPort : 47811;
  let qrData = `splitwise://join?gid=${group.id}&name=${encodeURIComponent(group.name)}&ip=${primaryIp}&port=${port}`;
  if (state.cloudConfig && state.cloudConfig.enabled && state.cloudConfig.url && state.cloudConfig.anonKey) {
    const cloudQs = getCompactCloudParams(state.cloudConfig.url, state.cloudConfig.anonKey);
    const hasNativeQr = isNativeApp && window.AndroidBridge && typeof window.AndroidBridge.generateQrSvg === 'function';
    if (cloudQs && (hasNativeQr || (qrData.length + 1 + cloudQs.length) <= 134)) {
      qrData += `&${cloudQs}`;
    }
  }

  const cloudTag = (state.cloudConfig && state.cloudConfig.enabled) ? ' • ☁️ Cloud Included' : '';
  const qrSubtext = `IP: ${primaryIp}:${port} • ID: ${group.id.slice(0, 8)}${cloudTag}`;
  const qrSig = `${qrData}|${qrSubtext}`;
  const cacheTarget = el.groupQrContainer || el.modalQrDisplay;
  if (cacheTarget && cacheTarget.dataset.qrSig === qrSig && cacheTarget.innerHTML) {
    if (el.modalQrSubtext) el.modalQrSubtext.textContent = qrSubtext;
    return;
  }

  const svg = generateQrSvgMarkup(qrData);
  if (svg) {
    if (el.groupQrContainer) {
      el.groupQrContainer.dataset.qrSig = qrSig;
      el.groupQrContainer.innerHTML = svg;
    }
    if (el.modalQrDisplay) {
      el.modalQrDisplay.dataset.qrSig = qrSig;
      el.modalQrDisplay.innerHTML = svg;
    }
  }
  if (el.modalQrSubtext) {
    el.modalQrSubtext.textContent = qrSubtext;
  }
}

// -------------------------------------------------------------
// 9. Add Expense & Custom Share Splitting
// -------------------------------------------------------------

function updateModalExcludedHighlight() {
  if (!el.expExcludedHighlight) return;
  const members = (state.currentGroupData && state.currentGroupData.members) || [];
  if (members.length <= 1) {
    el.expExcludedHighlight.style.display = 'none';
    el.expExcludedHighlight.textContent = '';
    return;
  }

  const involvedIds = new Set();
  if (state.payerMode === 'MULTI') {
    members.forEach((m) => {
      const inp = document.getElementById(`multi-payer-${m.id}`);
      if ((parseFloat(inp ? inp.value : 0) || 0) > 0.001) involvedIds.add(m.id);
    });
  } else if (el.expPaidBy && el.expPaidBy.value) {
    involvedIds.add(el.expPaidBy.value);
  }

  if (state.splitMode === 'EQUAL') {
    document.querySelectorAll('input[name="splitMember"]:checked').forEach((cb) => {
      involvedIds.add(cb.value);
    });
  } else {
    members.forEach((m) => {
      const inp = document.getElementById(`custom-share-${m.id}`);
      if ((parseFloat(inp ? inp.value : 0) || 0) > 0.001) involvedIds.add(m.id);
    });
  }

  const excludedNames = members.filter((m) => !involvedIds.has(m.id)).map((m) => m.name);
  if (excludedNames.length === 0) {
    el.expExcludedHighlight.style.display = 'none';
    el.expExcludedHighlight.textContent = '';
  } else {
    el.expExcludedHighlight.style.display = 'block';
    el.expExcludedHighlight.textContent =
      excludedNames.length === 1
        ? `⚠️ ${excludedNames[0]} is excluded from this payment`
        : `⚠️ ${excludedNames.join(', ')} are excluded from this payment`;
  }
}

function renderExpenseSplitCheckboxes(members, selectedSet = null) {
  if (!el.expSplitCheckboxes) return;
  const myDeviceId = state.info && state.info.deviceId;
  const myDevName = state.info && state.info.deviceName;
  el.expSplitCheckboxes.innerHTML = (members || [])
    .map((m) => {
      const isMe = myDeviceId && m.device_id === myDeviceId;
      const displayName = isMe && myDevName ? myDevName : m.name;
      const checked = !selectedSet || selectedSet.has(m.id) ? 'checked' : '';
      return `
    <label class="checkbox-label">
      <input type="checkbox" name="splitMember" value="${m.id}" ${checked}>
      <span>${escapeHtml(displayName)}${isMe ? ' (You)' : ''}</span>
    </label>
  `;
    })
    .join('');

  el.expSplitCheckboxes.querySelectorAll('input[name="splitMember"]').forEach((cb) => {
    cb.addEventListener('change', updateModalExcludedHighlight);
  });
}

const EXPENSE_CATEGORY_GROUPS = [
  {
    label: 'Quick',
    items: [
      { value: 'General', short: 'General', keywords: 'misc other general' },
      { value: 'Payment', short: 'Payment', keywords: 'settle paid upi transfer' },
    ],
  },
  {
    label: 'Food & Delivery',
    items: [
      { value: 'Swiggy / Zomato', short: 'Swiggy / Zomato', keywords: 'online food delivery order dinner lunch snacks' },
      { value: 'Zepto / Blinkit', short: 'Zepto / Blinkit', keywords: 'instamart bigbasket quick commerce instant grocery' },
      { value: 'Groceries', short: 'Groceries', keywords: 'vegetables milk sabzi supermarket kirana' },
      { value: 'Dining out', short: 'Dining out', keywords: 'restaurant cafe dinner lunch eat' },
      { value: 'Drinks / Chai', short: 'Drinks / Chai', keywords: 'coffee tea chai drinks bar beer' },
    ],
  },
  {
    label: 'Home & Bills',
    items: [
      { value: 'Rent', short: 'Rent', keywords: 'flat house pg hostel' },
      { value: 'Bills', short: 'Bills', keywords: 'electricity water gas light utility recharge' },
      { value: 'Wi-Fi', short: 'Wi-Fi', keywords: 'internet broadband airtel jio fiber' },
      { value: 'Maid / Cook', short: 'Maid / Cook', keywords: 'househelp cleaning didi cook' },
      { value: 'Household', short: 'Household', keywords: 'cleaning repair supplies soap detergent' },
    ],
  },
  {
    label: 'Travel & Outings',
    items: [
      { value: 'Cab / Auto', short: 'Cab / Auto', keywords: 'uber ola rapido rickshaw taxi metro ride' },
      { value: 'Fuel', short: 'Fuel', keywords: 'petrol diesel ev charging' },
      { value: 'Stay / Hotel', short: 'Stay / Hotel', keywords: 'airbnb resort room lodge trip' },
      { value: 'Travel', short: 'Travel', keywords: 'flight train bus ticket trip' },
      { value: 'Shopping', short: 'Shopping', keywords: 'amazon flipkart myntra clothes' },
      { value: 'Entertainment', short: 'Entertainment', keywords: 'movie bookmyshow netflix ott concert fun game' },
      { value: 'Medical', short: 'Medical', keywords: 'medicine pharmacy doctor hospital' },
    ],
  },
];

function setExpenseCategory(value) {
  const cleanVal = (value && String(value).trim()) ? String(value).trim() : 'General';
  if (el.expCategory) el.expCategory.value = cleanVal;
  const iconEl = document.getElementById('exp-category-icon');
  const labelEl = document.getElementById('exp-category-label');
  if (iconEl) iconEl.textContent = CATEGORY_ICONS[cleanVal] || '🧾';
  if (labelEl) labelEl.textContent = cleanVal === 'Payment' ? 'Payment / Settlement' : cleanVal;
}

function renderCategoryPickerGrid(query = '') {
  const body = document.getElementById('category-picker-body');
  if (!body) return;
  const q = (query || '').trim().toLowerCase();
  const current = (el.expCategory && el.expCategory.value) || 'General';
  let html = '';

  for (const grp of EXPENSE_CATEGORY_GROUPS) {
    const matches = q
      ? grp.items.filter((it) =>
          it.value.toLowerCase().includes(q) ||
          it.short.toLowerCase().includes(q) ||
          (it.keywords && it.keywords.includes(q))
        )
      : grp.items;
    if (matches.length === 0) continue;
    html += `
      <div class="cat-group-block">
        <div class="cat-group-heading">${escapeHtml(grp.label)}</div>
        <div class="cat-picker-grid">
          ${matches.map((it) => {
            const isSel = it.value.toLowerCase() === current.toLowerCase();
            const icon = CATEGORY_ICONS[it.value] || '🧾';
            return `
              <button type="button" class="cat-picker-tile${isSel ? ' selected' : ''}" data-pick-cat="${escapeHtml(it.value)}">
                <span class="cat-picker-emoji">${icon}</span>
                <span class="cat-picker-name">${escapeHtml(it.short)}</span>
              </button>
            `;
          }).join('')}
        </div>
      </div>
    `;
  }

  body.innerHTML = html || `
    <div style="text-align: center; padding: 24px 12px; color: var(--text-muted); font-size: 0.88rem;">
      No matching category found.
    </div>
  `;
}

(function bindExpenseCategoryPicker() {
  const trigger = document.getElementById('btn-exp-category-picker');
  const searchInp = document.getElementById('category-picker-search');
  const body = document.getElementById('category-picker-body');
  if (trigger) {
    trigger.addEventListener('click', () => {
      if (searchInp) searchInp.value = '';
      renderCategoryPickerGrid('');
      openModal('modal-category-picker');
      triggerHaptic();
    });
  }
  if (searchInp) {
    searchInp.addEventListener('input', () => {
      renderCategoryPickerGrid(searchInp.value);
    });
  }
  if (body) {
    body.addEventListener('click', (e) => {
      const tile = e.target.closest('.cat-picker-tile[data-pick-cat]');
      if (!tile) return;
      setExpenseCategory(tile.getAttribute('data-pick-cat'));
      closeModal('modal-category-picker');
      triggerHaptic();
    });
  }
})();

function setupAddExpenseModal() {
  state.editingExpenseId = null;
  state.payerMode = 'SINGLE';
  const data = state.currentGroupData;
  if (!data || !data.members) return;

  const myDeviceId = state.info && state.info.deviceId;
  const myDevName = state.info && state.info.deviceName;

  if (el.modalExpenseTitle) el.modalExpenseTitle.textContent = 'Add an Expense';
  if (el.btnSubmitExpense) el.btnSubmitExpense.textContent = 'Save Expense';

  el.expDesc.value = '';
  el.expAmount.value = '';
  el.expDate.value = new Date().toISOString().split('T')[0];
  setExpenseCategory('General');
  if (el.expRecurringFrequency) el.expRecurringFrequency.value = '';
  const recWrap = document.getElementById('exp-recurring-wrap');
  if (recWrap) recWrap.style.display = 'block';
  state.splitMode = 'EQUAL';

  el.expPaidBy.innerHTML = data.members
    .map((m) => {
      const isMe = myDeviceId && m.device_id === myDeviceId;
      const displayName = isMe && myDevName ? myDevName : m.name;
      return `<option value="${m.id}">${escapeHtml(displayName)}${isMe ? ' (You)' : ''}</option>`;
    })
    .join('');

  if (state.info) {
    const me = data.members.find((m) => m.device_id === state.info.deviceId);
    if (me) el.expPaidBy.value = me.id;
  }

  if (el.multiPayerInputs) el.multiPayerInputs.innerHTML = '';
  updatePayerModeUI();

  renderExpenseSplitCheckboxes(data.members);
  updateSplitModeUI();
  updateModalExcludedHighlight();
  openModal('modal-add-expense');
}

function openEditExpenseModal(expenseId) {
  const data = state.currentGroupData;
  if (!data || !data.expenses) return;

  const expense = data.expenses.find((e) => e.id === expenseId);
  if (!expense) return;

  state.editingExpenseId = expenseId;
  const isPayment = (expense.category === 'Payment') || (expense.description && expense.description.startsWith('Payment'));

  if (el.modalExpenseTitle) el.modalExpenseTitle.textContent = isPayment ? 'Edit Payment' : 'Edit Expense';
  if (el.btnSubmitExpense) el.btnSubmitExpense.textContent = isPayment ? 'Update Payment' : 'Update Expense';

  el.expDesc.value = expense.description || '';
  el.expAmount.value = expense.amount || '';
  el.expDate.value = expense.date || new Date().toISOString().split('T')[0];
  setExpenseCategory(expense.category || (isPayment ? 'Payment' : 'General'));
  if (el.expRecurringFrequency) el.expRecurringFrequency.value = '';
  const recWrap = document.getElementById('exp-recurring-wrap');
  if (recWrap) recWrap.style.display = 'none';

  const myDeviceId = state.info && state.info.deviceId;
  const myDevName = state.info && state.info.deviceName;

  el.expPaidBy.innerHTML = (data.members || [])
    .map((m) => {
      const isMe = myDeviceId && m.device_id === myDeviceId;
      const displayName = isMe && myDevName ? myDevName : m.name;
      return `<option value="${m.id}">${escapeHtml(displayName)}${isMe ? ' (You)' : ''}</option>`;
    })
    .join('');

  if (el.multiPayerInputs) el.multiPayerInputs.innerHTML = '';
  if (typeof expense.paid_by === 'string' && expense.paid_by.startsWith('[')) {
    state.payerMode = 'MULTI';
    updatePayerModeUI();
    try {
      const payers = JSON.parse(expense.paid_by);
      (data.members || []).forEach((m) => {
        const inp = document.getElementById(`multi-payer-${m.id}`);
        const found = payers.find((p) => p.memberId === m.id);
        if (inp) {
          const amt = found ? Number(found.amount) : 0;
          inp.value = amt > 0 ? amt.toFixed(2) : '';
        }
      });
    } catch (_) {}
    updatePayerMath();
  } else {
    state.payerMode = 'SINGLE';
    el.expPaidBy.value = expense.paid_by;
    updatePayerModeUI();
  }

  // Determine split mode & prefill
  const split = expense.split_between || [];
  let isCustom = false;
  const customMap = {};

  for (const item of split) {
    if (typeof item === 'object' && item !== null && item.memberId) {
      isCustom = true;
      customMap[item.memberId] = item.share;
    }
  }

  const positiveSplitIds = new Set(
    split
      .filter((s) => (typeof s === 'object' && s !== null ? (Number(s.share) || 0) > 0.001 : Boolean(s)))
      .map((s) => (typeof s === 'object' ? s.memberId : s))
  );
  renderExpenseSplitCheckboxes(data.members || [], positiveSplitIds.size === 0 ? null : positiveSplitIds);

  if (isCustom) {
    state.splitMode = 'CUSTOM';
    updateSplitModeUI();
    (data.members || []).forEach((m) => {
      const inp = document.getElementById(`custom-share-${m.id}`);
      if (inp) {
        const shareVal = customMap[m.id] !== undefined ? Number(customMap[m.id]) : 0;
        inp.value = shareVal > 0 ? shareVal.toFixed(2) : '';
      }
    });
    updateSplitMath();
  } else {
    state.splitMode = 'EQUAL';
    updateSplitModeUI();
  }

  updateModalExcludedHighlight();
  openModal('modal-add-expense');
}

function updatePayerModeUI() {
  if (state.payerMode === 'SINGLE') {
    if (el.btnPayerSingle) el.btnPayerSingle.classList.add('active');
    if (el.btnPayerMulti) el.btnPayerMulti.classList.remove('active');
    if (el.singlePayerContainer) el.singlePayerContainer.style.display = 'block';
    if (el.multiPayerContainer) el.multiPayerContainer.style.display = 'none';
  } else {
    if (el.btnPayerSingle) el.btnPayerSingle.classList.remove('active');
    if (el.btnPayerMulti) el.btnPayerMulti.classList.add('active');
    if (el.singlePayerContainer) el.singlePayerContainer.style.display = 'none';
    if (el.multiPayerContainer) el.multiPayerContainer.style.display = 'block';

    const members = (state.currentGroupData && state.currentGroupData.members) || [];
    const total = parseFloat(el.expAmount.value) || 0;
    const myDeviceId = state.info && state.info.deviceId;
    const myDevName = state.info && state.info.deviceName;

    if (el.multiPayerInputs && el.multiPayerInputs.children.length === 0) {
      el.multiPayerInputs.innerHTML = members
        .map((m, idx) => {
          const isMe = myDeviceId && m.device_id === myDeviceId;
          const displayName = isMe && myDevName ? myDevName : m.name;
          const initialVal = (idx === 0 && total > 0) ? total.toFixed(2) : '';
          return `
            <div class="multi-payer-row">
              <span class="multi-payer-name">${escapeHtml(displayName)}${isMe ? ' (You)' : ''}</span>
              <input type="number" step="0.01" min="0" class="multi-payer-input" id="multi-payer-${m.id}" placeholder="0.00" value="${initialVal}">
            </div>
          `;
        })
        .join('');

      el.multiPayerInputs.querySelectorAll('input').forEach((inp) => {
        inp.addEventListener('input', () => {
          updatePayerMath();
          updateModalExcludedHighlight();
        });
      });
    }
    updatePayerMath();
    updateModalExcludedHighlight();
  }
}

function updatePayerMath() {
  if (state.payerMode !== 'MULTI') return;
  const total = parseFloat(el.expAmount.value) || 0;
  const inputs = el.multiPayerInputs ? el.multiPayerInputs.querySelectorAll('input') : [];
  let allocated = 0;
  inputs.forEach((inp) => {
    allocated += parseFloat(inp.value) || 0;
  });
  allocated = Math.round(allocated * 100) / 100;
  const remaining = Math.round((total - allocated) * 100) / 100;

  if (el.payerMathTotal) el.payerMathTotal.textContent = formatMoney(total);
  if (el.payerMathAllocated) el.payerMathAllocated.textContent = formatMoney(allocated);
  if (el.payerMathRemaining) {
    if (Math.abs(remaining) < 0.01) {
      el.payerMathRemaining.textContent = '₹0.00 (Balanced ✅)';
      el.payerMathRemaining.className = 'split-math-val balanced';
    } else if (remaining > 0) {
      el.payerMathRemaining.textContent = `+${formatMoney(remaining)} left`;
      el.payerMathRemaining.className = 'split-math-val under';
    } else {
      el.payerMathRemaining.textContent = `-${formatMoney(Math.abs(remaining))} over`;
      el.payerMathRemaining.className = 'split-math-val over';
    }
  }
}

function autoFillPayerRemaining() {
  const total = parseFloat(el.expAmount.value) || 0;
  const inputs = el.multiPayerInputs ? Array.from(el.multiPayerInputs.querySelectorAll('input')) : [];
  if (inputs.length === 0) return;

  let allocated = 0;
  inputs.forEach((inp) => {
    allocated += parseFloat(inp.value) || 0;
  });
  const remaining = Math.round((total - allocated) * 100) / 100;

  if (Math.abs(remaining) < 0.01) {
    showToast('Paid amounts are already balanced!');
    return;
  }

  const members = (state.currentGroupData && state.currentGroupData.members) || [];
  const myDeviceId = state.info && state.info.deviceId;
  const me = members.find((m) => m.device_id === myDeviceId);
  let targetInput = inputs[0];
  if (me) {
    const myInp = document.getElementById(`multi-payer-${me.id}`);
    if (myInp) targetInput = myInp;
  }

  const currentVal = parseFloat(targetInput.value) || 0;
  const newVal = Math.max(0, Math.round((currentVal + remaining) * 100) / 100);
  targetInput.value = newVal.toFixed(2);
  updatePayerMath();
}

function resetEqualPayers() {
  const members = (state.currentGroupData && state.currentGroupData.members) || [];
  const total = parseFloat(el.expAmount.value) || 0;
  if (members.length === 0) return;

  const shareEach = Math.floor((total / members.length) * 100) / 100;
  const remainder = Math.round((total - shareEach * members.length) * 100) / 100;

  members.forEach((m, idx) => {
    const inp = document.getElementById(`multi-payer-${m.id}`);
    if (inp) {
      const val = idx === 0 ? shareEach + remainder : shareEach;
      inp.value = val > 0 ? val.toFixed(2) : '';
    }
  });
  updatePayerMath();
}

function computeResolvedCustomSplits(totalAmount) {
  const members = (state.currentGroupData && state.currentGroupData.members) || [];
  if (state.splitMode === 'CUSTOM') {
    return members.map((m) => {
      const inp = document.getElementById(`custom-share-${m.id}`);
      return { memberId: m.id, share: Math.max(0, Math.round((parseFloat(inp ? inp.value : 0) || 0) * 100) / 100) };
    });
  }
  const weights = members.map((m) => {
    const inp = document.getElementById(`custom-share-${m.id}`);
    return Math.max(0, parseFloat(inp ? inp.value : 0) || 0);
  });
  const sumW = weights.reduce((a, b) => a + b, 0);
  if (sumW <= 0) return members.map((m) => ({ memberId: m.id, share: 0 }));

  const out = [];
  let running = 0;
  let lastNonZeroIdx = -1;
  weights.forEach((w, idx) => {
    if (w > 0) lastNonZeroIdx = idx;
  });
  for (let i = 0; i < members.length; i++) {
    let amt = Math.round(((totalAmount * weights[i]) / sumW) * 100) / 100;
    if (i === lastNonZeroIdx) {
      amt = Math.max(0, Math.round((totalAmount - running) * 100) / 100);
    } else {
      running = Math.round((running + amt) * 100) / 100;
    }
    if (amt > 0.001) {
      out.push({ memberId: members[i].id, share: amt });
    }
  }
  return out;
}

function updateSplitMath() {
  if (state.splitMode === 'EQUAL') return;
  updateModalExcludedHighlight();
  const total = parseFloat(el.expAmount.value) || 0;
  const inputs = el.expCustomSplitInputs ? el.expCustomSplitInputs.querySelectorAll('input') : [];
  let allocated = 0;
  inputs.forEach((inp) => {
    allocated += parseFloat(inp.value) || 0;
  });
  allocated = Math.round(allocated * 100) / 100;

  if (state.splitMode === 'PERCENT') {
    const remPct = Math.round((100 - allocated) * 100) / 100;
    if (el.mathTotal) el.mathTotal.textContent = `100% (${formatMoney(total)})`;
    if (el.mathAllocated) el.mathAllocated.textContent = `${allocated}%`;
    if (el.mathRemaining) {
      if (Math.abs(remPct) < 0.05) {
        el.mathRemaining.textContent = '100% (Balanced ✅)';
        el.mathRemaining.className = 'split-math-val balanced';
      } else if (remPct > 0) {
        el.mathRemaining.textContent = `+${remPct}% left`;
        el.mathRemaining.className = 'split-math-val under';
      } else {
        el.mathRemaining.textContent = `-${Math.abs(remPct)}% over`;
        el.mathRemaining.className = 'split-math-val over';
      }
    }
    return;
  }

  if (state.splitMode === 'SHARES') {
    if (el.mathTotal) el.mathTotal.textContent = formatMoney(total);
    if (el.mathAllocated) el.mathAllocated.textContent = `${allocated}x total`;
    if (el.mathRemaining) {
      el.mathRemaining.textContent = allocated > 0 ? `${formatMoney(total / allocated)} / 1x` : 'Set weights';
      el.mathRemaining.className = allocated > 0 ? 'split-math-val balanced' : 'split-math-val under';
    }
    return;
  }

  const remaining = Math.round((total - allocated) * 100) / 100;
  if (el.mathTotal) el.mathTotal.textContent = formatMoney(total);
  if (el.mathAllocated) el.mathAllocated.textContent = formatMoney(allocated);
  if (el.mathRemaining) {
    if (Math.abs(remaining) < 0.01) {
      el.mathRemaining.textContent = '₹0.00 (Balanced ✅)';
      el.mathRemaining.className = 'split-math-val balanced';
    } else if (remaining > 0) {
      el.mathRemaining.textContent = `+${formatMoney(remaining)} left`;
      el.mathRemaining.className = 'split-math-val under';
    } else {
      el.mathRemaining.textContent = `-${formatMoney(Math.abs(remaining))} over`;
      el.mathRemaining.className = 'split-math-val over';
    }
  }
}

function autoSplitRemaining() {
  const target = state.splitMode === 'PERCENT' ? 100 : (parseFloat(el.expAmount.value) || 0);
  if (state.splitMode === 'SHARES') {
    resetEqualShares();
    return;
  }
  const inputs = el.expCustomSplitInputs ? Array.from(el.expCustomSplitInputs.querySelectorAll('input')) : [];
  if (inputs.length === 0) return;

  let allocated = 0;
  inputs.forEach((inp) => {
    allocated += parseFloat(inp.value) || 0;
  });
  const remaining = Math.round((target - allocated) * 100) / 100;

  if (Math.abs(remaining) < 0.01) {
    showToast('Shares are already balanced!');
    return;
  }

  const lastInput = inputs[inputs.length - 1];
  const currentVal = parseFloat(lastInput.value) || 0;
  const newVal = Math.max(0, Math.round((currentVal + remaining) * 100) / 100);
  lastInput.value = newVal.toFixed(2);
  updateSplitMath();
}

function resetEqualShares() {
  const members = (state.currentGroupData && state.currentGroupData.members) || [];
  if (members.length === 0) return;

  if (state.splitMode === 'SHARES') {
    members.forEach((m) => {
      const inp = document.getElementById(`custom-share-${m.id}`);
      if (inp) inp.value = '1';
    });
    updateSplitMath();
    return;
  }

  const target = state.splitMode === 'PERCENT' ? 100 : (parseFloat(el.expAmount.value) || 0);
  const shareEach = Math.floor((target / members.length) * 100) / 100;
  const remainder = Math.round((target - shareEach * members.length) * 100) / 100;

  members.forEach((m, idx) => {
    const inp = document.getElementById(`custom-share-${m.id}`);
    if (inp) {
      const val = idx === members.length - 1 ? shareEach + remainder : shareEach;
      inp.value = val > 0 ? val.toFixed(2) : '';
    }
  });
  updateSplitMath();
}

function updateSplitModeUI() {
  if (el.btnSplitEqual) el.btnSplitEqual.classList.toggle('active', state.splitMode === 'EQUAL');
  if (el.btnSplitCustom) el.btnSplitCustom.classList.toggle('active', state.splitMode === 'CUSTOM');
  if (el.btnSplitPercent) el.btnSplitPercent.classList.toggle('active', state.splitMode === 'PERCENT');
  if (el.btnSplitShares) el.btnSplitShares.classList.toggle('active', state.splitMode === 'SHARES');

  if (state.splitMode === 'EQUAL') {
    el.expSplitCheckboxes.style.display = 'grid';
    el.expCustomSplitContainer.style.display = 'none';
    updateModalExcludedHighlight();
  } else {
    el.expSplitCheckboxes.style.display = 'none';
    el.expCustomSplitContainer.style.display = 'block';

    const members = (state.currentGroupData && state.currentGroupData.members) || [];
    const total = parseFloat(el.expAmount.value) || 0;
    let initVal = '';
    let placeholderVal = '0.00';
    let stepAttr = '0.01';
    let suffix = '₹';
    if (state.splitMode === 'CUSTOM') {
      initVal = (total > 0 && members.length > 0) ? (total / members.length).toFixed(2) : '';
      placeholderVal = '0.00';
      suffix = '₹';
    } else if (state.splitMode === 'PERCENT') {
      initVal = members.length > 0 ? (100 / members.length).toFixed(2) : '';
      placeholderVal = '0.00';
      suffix = '%';
    } else if (state.splitMode === 'SHARES') {
      initVal = '1';
      placeholderVal = '0';
      stepAttr = '0.5';
      suffix = 'x';
    }

    if (el.expCustomSplitInputs) {
      el.expCustomSplitInputs.innerHTML = members
        .map(
          (m) => `
        <div class="custom-split-row">
          <span class="custom-split-name">${escapeHtml(m.name)}</span>
          <div style="display: flex; align-items: center; gap: 6px;">
            <input type="number" step="${stepAttr}" min="0" class="custom-split-input" id="custom-share-${m.id}" placeholder="${placeholderVal}" value="${initVal}">
            <span style="font-size: 0.78rem; color: var(--text-dim); min-width: 14px;">${suffix}</span>
          </div>
        </div>
      `
        )
        .join('');

      el.expCustomSplitInputs.querySelectorAll('input').forEach((inp) => {
        inp.addEventListener('input', updateSplitMath);
      });
    }
    updateSplitMath();
  }
}

safeOn(el.btnPayerSingle, 'click', () => {
  state.payerMode = 'SINGLE';
  updatePayerModeUI();
  updateModalExcludedHighlight();
});

safeOn(el.btnPayerMulti, 'click', () => {
  state.payerMode = 'MULTI';
  updatePayerModeUI();
  updateModalExcludedHighlight();
});

safeOn(el.expPaidBy, 'change', updateModalExcludedHighlight);

safeOn(el.btnAutoFillPayerRemaining, 'click', autoFillPayerRemaining);
safeOn(el.btnResetEqualPayers, 'click', resetEqualPayers);

safeOn(el.btnSplitEqual, 'click', () => {
  state.splitMode = 'EQUAL';
  updateSplitModeUI();
});

safeOn(el.btnSplitCustom, 'click', () => {
  state.splitMode = 'CUSTOM';
  updateSplitModeUI();
});

safeOn(el.btnSplitPercent, 'click', () => {
  state.splitMode = 'PERCENT';
  updateSplitModeUI();
});

safeOn(el.btnSplitShares, 'click', () => {
  state.splitMode = 'SHARES';
  updateSplitModeUI();
});

safeOn(el.expAmount, 'input', () => {
  if (state.splitMode !== 'EQUAL') updateSplitMath();
  if (state.payerMode === 'MULTI') updatePayerMath();
});

safeOn(el.btnAutoSplitRemaining, 'click', autoSplitRemaining);
safeOn(el.btnResetEqualShares, 'click', resetEqualShares);

safeOn(el.fabAddExpense, 'click', setupAddExpenseModal);

safeOn(el.formAddExpense, 'submit', async (e) => {
  e.preventDefault();
  const description = el.expDesc.value.trim();
  const amount = parseFloat(el.expAmount.value);
  const date = el.expDate.value;
  const category = el.expCategory.value;

  if (!description) {
    showToast('Please enter an expense description');
    return;
  }
  if (isNaN(amount) || amount <= 0) {
    showToast('Please enter a valid amount greater than ₹0');
    return;
  }

  let paidBy = '';
  if (state.payerMode === 'MULTI') {
    const members = (state.currentGroupData && state.currentGroupData.members) || [];
    let allocatedTotal = 0;
    const payers = [];
    members.forEach((m) => {
      const inp = document.getElementById(`multi-payer-${m.id}`);
      const val = parseFloat(inp ? inp.value : 0) || 0;
      if (val > 0.001) {
        payers.push({ memberId: m.id, amount: Math.round(val * 100) / 100 });
        allocatedTotal += val;
      }
    });

    allocatedTotal = Math.round(allocatedTotal * 100) / 100;
    const diff = Math.round((amount - allocatedTotal) * 100) / 100;
    if (Math.abs(diff) > 0.05) {
      const autoAdjust = confirm(
        `Total amount paid (${formatMoney(allocatedTotal)}) does not match expense amount (${formatMoney(amount)}).\nDifference: ${formatMoney(diff)}.\n\nAdjust difference automatically?`
      );
      if (autoAdjust) {
        autoFillPayerRemaining();
        payers.length = 0;
        members.forEach((m) => {
          const inp = document.getElementById(`multi-payer-${m.id}`);
          const val = parseFloat(inp ? inp.value : 0) || 0;
          if (val > 0.001) {
            payers.push({ memberId: m.id, amount: Math.round(val * 100) / 100 });
          }
        });
      } else {
        return;
      }
    }
    if (payers.length === 0) {
      showToast('Please allocate the amount paid to at least one person');
      return;
    }
    paidBy = JSON.stringify(payers);
  } else {
    paidBy = el.expPaidBy.value;
  }

  if (!description) {
    showToast('Please enter an expense description');
    return;
  }
  if (isNaN(amount) || amount <= 0) {
    showToast('Please enter a valid amount greater than ₹0');
    return;
  }

  let splitBetween = [];
  if (state.splitMode === 'EQUAL') {
    const checkboxes = document.querySelectorAll('input[name="splitMember"]:checked');
    splitBetween = Array.from(checkboxes).map((cb) => cb.value);
    if (splitBetween.length === 0) {
      alert('Please select at least one person to split with.');
      return;
    }
  } else if (state.splitMode === 'PERCENT') {
    const members = (state.currentGroupData && state.currentGroupData.members) || [];
    let pctSum = 0;
    members.forEach((m) => {
      const inp = document.getElementById(`custom-share-${m.id}`);
      pctSum += parseFloat(inp ? inp.value : 0) || 0;
    });
    pctSum = Math.round(pctSum * 100) / 100;
    if (Math.abs(100 - pctSum) > 0.1) {
      const autoAdjust = confirm(`Percentages sum to ${pctSum}% instead of 100%.\nAdjust remaining percentage to last member?`);
      if (autoAdjust) {
        autoSplitRemaining();
      } else {
        return;
      }
    }
    splitBetween = computeResolvedCustomSplits(amount);
  } else if (state.splitMode === 'SHARES') {
    splitBetween = computeResolvedCustomSplits(amount);
    const totalResolved = splitBetween.reduce((s, x) => s + x.share, 0);
    if (totalResolved <= 0) {
      alert('Please assign at least 1 share weight.');
      return;
    }
  } else {
    const members = (state.currentGroupData && state.currentGroupData.members) || [];
    let allocatedTotal = 0;
    splitBetween = members
      .map((m) => {
        const inp = document.getElementById(`custom-share-${m.id}`);
        const shareVal = parseFloat(inp ? inp.value : 0) || 0;
        allocatedTotal += shareVal;
        return { memberId: m.id, share: shareVal };
      })
      .filter((x) => x.share > 0.001);

    allocatedTotal = Math.round(allocatedTotal * 100) / 100;
    const diff = Math.round((amount - allocatedTotal) * 100) / 100;
    if (Math.abs(diff) > 0.05) {
      const autoAdjust = confirm(
        `Shares total (${formatMoney(allocatedTotal)}) does not match expense amount (${formatMoney(amount)}).\nDifference: ${formatMoney(diff)}.\n\nWould you like to automatically adjust the difference to the last member?`
      );
      if (autoAdjust) {
        autoSplitRemaining();
        splitBetween = members
          .map((m) => {
            const inp = document.getElementById(`custom-share-${m.id}`);
            return { memberId: m.id, share: parseFloat(inp ? inp.value : 0) || 0 };
          })
          .filter((x) => x.share > 0.001);
      } else {
        return;
      }
    }
    if (splitBetween.length === 0) {
      alert('Please assign a share greater than ₹0 to at least one person.');
      return;
    }
  }

  const recFreq = (!state.editingExpenseId && el.expRecurringFrequency) ? el.expRecurringFrequency.value : '';
  closeModal('modal-add-expense');

  let res;
  if (state.editingExpenseId) {
    res = await fetchApi(`/api/groups/${state.activeGroupId}/expenses/${state.editingExpenseId}`, {
      method: 'PUT',
      body: JSON.stringify({ description, amount, paidBy, splitBetween, category, date }),
    });
    if (res) {
      triggerHaptic();
      showToast('Expense updated & synced');
    }
  } else {
    res = await fetchApi(`/api/groups/${state.activeGroupId}/expenses`, {
      method: 'POST',
      body: JSON.stringify({ description, amount, paidBy, splitBetween, category, date }),
    });
    if (res) {
      if (recFreq) {
        await fetchApi(`/api/groups/${state.activeGroupId}/recurring`, {
          method: 'POST',
          body: JSON.stringify({
            description,
            amount,
            paidBy,
            splitBetween,
            category,
            frequency: recFreq,
            firstDueDate: date,
          }),
        });
      }
      triggerHaptic();
      showToast(recFreq ? `Recorded & scheduled ${recFreq.toLowerCase()} repeat!` : 'Expense recorded & synced');
    }
  }

  state.editingExpenseId = null;
  if (res) {
    await loadGroupDetail(state.activeGroupId, false);
    refreshData();
    if (state.activeView === 'view-activity') {
      loadActivityFeed();
    }
  }
});

function updateSettleModalPreview() {
  if (!state.pendingSettlement) return;
  const { maxAmount, payerName, receiverName } = state.pendingSettlement;
  const typed = el.inputSettleAmount ? parseFloat(el.inputSettleAmount.value) : maxAmount;
  const displayAmt = !isNaN(typed) && typed > 0 ? typed : 0;

  if (el.settleSummaryText) {
    el.settleSummaryText.textContent = `${payerName} pays ${formatMoney(displayAmt)} to ${receiverName}`;
  }
  if (el.settleOwedHint) {
    const remaining = Math.round((maxAmount - displayAmt) * 100) / 100;
    if (remaining > 0.01) {
      el.settleOwedHint.textContent = `Total owed: ${formatMoney(maxAmount)} • Remaining after payment: ${formatMoney(remaining)}`;
    } else if (remaining < -0.01) {
      el.settleOwedHint.textContent = `Total owed: ${formatMoney(maxAmount)} • Exceeds owed balance by ${formatMoney(Math.abs(remaining))}`;
    } else {
      el.settleOwedHint.textContent = `Total owed: ${formatMoney(maxAmount)} • Settling in full`;
    }
  }
}

safeOn(el.inputSettleAmount, 'input', updateSettleModalPreview);

// Settle Up Handler (Supports Partial & Full Direct Ledger Settlements)
function promptSettleUp(payerId, receiverId, amount, payerName, receiverName) {
  const roundedOwed = Math.round((Number(amount) || 0) * 100) / 100;
  state.pendingSettlement = { payerId, receiverId, amount: roundedOwed, maxAmount: roundedOwed, payerName, receiverName };
  if (el.inputSettleAmount) {
    el.inputSettleAmount.value = roundedOwed.toFixed(2);
  }
  updateSettleModalPreview();
  openModal('modal-settle-up');
}

safeOn(el.btnConfirmSettle, 'click', async () => {
  if (!state.pendingSettlement) return;
  const { payerId, receiverId, maxAmount } = state.pendingSettlement;
  const rawAmt = el.inputSettleAmount ? parseFloat(el.inputSettleAmount.value) : state.pendingSettlement.amount;
  if (isNaN(rawAmt) || rawAmt <= 0) {
    showToast('Please enter a valid payment amount greater than ₹0');
    return;
  }
  const payAmount = Math.round(rawAmt * 100) / 100;
  if (payAmount <= 0) {
    showToast('Please enter a payment amount greater than ₹0.00');
    return;
  }
  if (maxAmount > 0 && payAmount - maxAmount > 0.01) {
    const ok = confirm(
      `${formatMoney(payAmount)} exceeds the current owed balance (${formatMoney(maxAmount)}).\n\nRecord this overpayment anyway?`
    );
    if (!ok) return;
  }

  closeModal('modal-settle-up');

  const res = await fetchApi(`/api/groups/${state.activeGroupId}/settle`, {
    method: 'POST',
    body: JSON.stringify({
      payerMemberId: payerId,
      receiverMemberId: receiverId,
      amount: payAmount,
    }),
  });

  if (res) {
    triggerHaptic();
    showToast(`Recorded ${formatMoney(payAmount)} payment in ledger`);
    await loadGroupDetail(state.activeGroupId, false);
    refreshData();
    if (state.activeView === 'view-activity') {
      loadActivityFeed();
    }
  }
});

async function deleteExpense(expenseId) {
  if (!confirm('Are you sure you want to delete this expense?')) return;
  const res = await fetchApi(`/api/groups/${state.activeGroupId}/expenses/${expenseId}`, {
    method: 'DELETE',
  });
  if (res) {
    showToast('Expense deleted');
    await loadGroupDetail(state.activeGroupId, false);
    refreshData();
    if (state.activeView === 'view-activity') {
      loadActivityFeed();
    }
  }
}

async function deleteCurrentGroup() {
  if (!state.activeGroupId) return;
  const groupName = (state.currentGroupData && state.currentGroupData.group && state.currentGroupData.group.name) || 'this group';
  const confirmed = confirm(`Are you sure you want to delete "${groupName}"?\n\nAll expenses, balances, and history for this group will be permanently deleted.`);
  if (!confirmed) return;

  const res = await fetchApi(`/api/groups/${state.activeGroupId}`, {
    method: 'DELETE',
  });
  if (res) {
    showToast(`Group "${groupName}" deleted`);
    state.activeGroupId = null;
    state.currentGroupData = null;
    switchView('view-groups');
    await refreshData();
  }
}

async function leaveGroupById(groupId) {
  const targetGid = groupId || state.activeGroupId;
  if (!targetGid) return;
  const grpObj = (state.currentGroupData && state.currentGroupData.group && state.currentGroupData.group.id === targetGid)
    ? state.currentGroupData
    : (state.groups || []).find((g) => g.id === targetGid);
  const groupName = (grpObj && grpObj.group ? grpObj.group.name : (grpObj && grpObj.name)) || 'this group';
  const myDevId = state.info && state.info.deviceId;
  const membersList = (grpObj && grpObj.members) || [];
  const balMap = (grpObj && grpObj.balances) || {};
  const myMem = myDevId ? membersList.find((m) => m.device_id === myDevId) : null;
  const myBal = myMem ? (Number(balMap[myMem.id]) || 0) : 0;

  let balWarn = '';
  if (myBal > 0.01) balWarn = `\n\n⚠️ Note: You are currently owed ${formatMoney(myBal)} in this group.`;
  else if (myBal < -0.01) balWarn = `\n\n⚠️ Note: You currently owe ${formatMoney(Math.abs(myBal))} in this group.`;

  const confirmed = confirm(`Leave "${groupName}"?${balWarn}\n\nThis group will be removed from your device and other members will see you left.`);
  if (!confirmed) return;

  const res = await fetchApi(`/api/groups/${targetGid}/leave`, { method: 'POST' });
  if (res && res.success) {
    closeModal('modal-group-actions');
    closeModal('modal-group-info');
    showToast(`Left "${groupName}"`);
    if (state.activeGroupId === targetGid) {
      state.activeGroupId = null;
      state.currentGroupData = null;
      switchView('view-groups');
    }
    await refreshData();
  } else {
    showToast((res && res.error) || 'Could not leave group');
  }
}
window.leaveGroupById = leaveGroupById;

async function removeMemberFromGroup(groupId, memberId, memberName) {
  if (!groupId || !memberId) return;
  const grpObj = (state.currentGroupData && state.currentGroupData.group && state.currentGroupData.group.id === groupId)
    ? state.currentGroupData
    : (state.groups || []).find((g) => g.id === groupId);
  const groupName = (grpObj && grpObj.group ? grpObj.group.name : (grpObj && grpObj.name)) || 'this group';
  const balMap = (grpObj && grpObj.balances) || {};
  const memBal = Number(balMap[memberId]) || 0;

  let balWarn = '';
  if (memBal > 0.01) balWarn = `\n\n⚠️ ${memberName} is currently owed ${formatMoney(memBal)}. Past expenses stay in history as "${memberName} (left)".`;
  else if (memBal < -0.01) balWarn = `\n\n⚠️ ${memberName} currently owes ${formatMoney(Math.abs(memBal))}. Past expenses stay in history as "${memberName} (left)".`;

  const confirmed = confirm(`Remove "${memberName}" from "${groupName}"?${balWarn}\n\nOnly the group owner can remove members.`);
  if (!confirmed) return;

  const res = await fetchApi(`/api/groups/${groupId}/members/${memberId}`, { method: 'DELETE' });
  if (res && res.success) {
    showToast(`Removed "${memberName}" from "${groupName}"`);
    await refreshData();
    if (state.activeGroupId === groupId) {
      await loadGroupDetail(groupId, false);
    }
    const infoModal = document.getElementById('modal-group-info');
    if (infoModal && infoModal.classList.contains('open')) {
      openGroupInfo(groupId);
    }
  } else {
    showToast((res && res.error) || 'Only the group owner can remove members');
  }
}
window.removeMemberFromGroup = removeMemberFromGroup;

safeOn(el.btnLeaveGroup, 'click', () => leaveGroupById(state.activeGroupId));
safeOn(el.btnMembersLeaveGroup, 'click', () => leaveGroupById(state.activeGroupId));
safeOn(el.btnDeleteGroup, 'click', deleteCurrentGroup);
window.deleteCurrentGroup = deleteCurrentGroup;

const groupCustomizerState = {
  create: { groupType: 'other', icon: '', tripDatesEnabled: false, tripStart: '', tripEnd: '' },
  edit: { groupType: 'other', icon: '', tripDatesEnabled: false, tripStart: '', tripEnd: '' },
};

function renderGroupCustomizerUI(prefix) {
  const st = groupCustomizerState[prefix];
  if (!st) return;
  const def = GROUP_TYPE_DEFAULTS[sanitizeGroupType(st.groupType)];
  const iconBtn = document.getElementById(`${prefix}-group-icon-btn`);
  const iconPreview = document.getElementById(`${prefix}-group-icon-preview`);
  const customInput = document.getElementById(`${prefix}-group-custom-emoji`);
  const typeGrid = document.getElementById(`${prefix}-group-type-grid`);
  const tripSection = document.getElementById(`${prefix}-trip-dates-section`);
  const tripToggle = document.getElementById(`${prefix}-trip-dates-toggle`);
  const tripInputs = document.getElementById(`${prefix}-trip-dates-inputs`);
  const startInp = document.getElementById(`${prefix}-trip-start`);
  const endInp = document.getElementById(`${prefix}-trip-end`);
  const emojiGrid = document.getElementById(`${prefix}-group-emoji-grid`);

  if (iconBtn) iconBtn.className = `group-icon-picker-btn ${def.cls}`;
  if (iconPreview) iconPreview.textContent = st.icon || def.icon;
  if (customInput && document.activeElement !== customInput) customInput.value = st.icon || '';
  if (typeGrid) {
    typeGrid.querySelectorAll('.group-type-card').forEach((card) => {
      card.classList.toggle('active', card.getAttribute('data-group-type') === st.groupType);
    });
  }
  const isTrip = st.groupType === 'trip';
  if (tripSection) tripSection.style.display = isTrip ? 'block' : 'none';
  if (tripToggle) tripToggle.checked = Boolean(isTrip && st.tripDatesEnabled);
  if (tripInputs) tripInputs.style.display = (isTrip && st.tripDatesEnabled) ? 'flex' : 'none';
  if (startInp && document.activeElement !== startInp) startInp.value = st.tripStart || '';
  if (endInp && document.activeElement !== endInp) endInp.value = st.tripEnd || '';
  if (emojiGrid) {
    emojiGrid.querySelectorAll('.emoji-option-btn').forEach((b) => {
      b.classList.toggle('selected', b.dataset.emoji === (st.icon || def.icon));
    });
  }
}

function resetGroupCustomizer(prefix, meta = null) {
  const st = groupCustomizerState[prefix];
  if (!st) return;
  const groupType = sanitizeGroupType(meta && (meta.group_type || meta.groupType));
  const icon = meta && meta.icon ? String(meta.icon).trim() : '';
  const tripStart = (groupType === 'trip' && meta) ? (meta.trip_start || meta.tripStart || '').trim() : '';
  const tripEnd = (groupType === 'trip' && meta) ? (meta.trip_end || meta.tripEnd || '').trim() : '';
  st.groupType = groupType;
  st.icon = icon;
  st.tripStart = tripStart;
  st.tripEnd = tripEnd;
  st.tripDatesEnabled = Boolean(groupType === 'trip' && (tripStart || tripEnd));
  const tray = document.getElementById(`${prefix}-group-emoji-picker`);
  if (tray) tray.style.display = 'none';
  renderGroupCustomizerUI(prefix);
}
window.resetGroupCustomizer = resetGroupCustomizer;

function getGroupCustomizerMeta(prefix) {
  const st = groupCustomizerState[prefix];
  if (!st) return { groupType: 'other', icon: '', tripStart: '', tripEnd: '' };
  const startInp = document.getElementById(`${prefix}-trip-start`);
  const endInp = document.getElementById(`${prefix}-trip-end`);
  const customInput = document.getElementById(`${prefix}-group-custom-emoji`);
  const groupType = sanitizeGroupType(st.groupType);
  const icon = customInput && customInput.value.trim() ? customInput.value.trim() : (st.icon || '');
  const tripStart = (groupType === 'trip' && st.tripDatesEnabled && startInp) ? startInp.value.trim() : '';
  const tripEnd = (groupType === 'trip' && st.tripDatesEnabled && endInp) ? endInp.value.trim() : '';
  return { groupType, icon, tripStart, tripEnd };
}

function bindGroupCustomizer(prefix) {
  const iconBtn = document.getElementById(`${prefix}-group-icon-btn`);
  const tray = document.getElementById(`${prefix}-group-emoji-picker`);
  const emojiGrid = document.getElementById(`${prefix}-group-emoji-grid`);
  const customInput = document.getElementById(`${prefix}-group-custom-emoji`);
  const resetBtn = document.getElementById(`btn-${prefix}-emoji-reset`);
  const typeGrid = document.getElementById(`${prefix}-group-type-grid`);
  const tripToggle = document.getElementById(`${prefix}-trip-dates-toggle`);
  const startInp = document.getElementById(`${prefix}-trip-start`);
  const endInp = document.getElementById(`${prefix}-trip-end`);
  const st = groupCustomizerState[prefix];
  if (!st) return;

  if (emojiGrid && !emojiGrid.dataset.built) {
    emojiGrid.dataset.built = '1';
    emojiGrid.innerHTML = GROUP_EMOJI_OPTIONS.map(
      (em) => `<button type="button" class="emoji-option-btn" data-emoji="${em}">${em}</button>`
    ).join('');
    emojiGrid.addEventListener('click', (e) => {
      const btn = e.target.closest('.emoji-option-btn[data-emoji]');
      if (!btn) return;
      st.icon = btn.dataset.emoji;
      if (customInput) customInput.value = st.icon;
      renderGroupCustomizerUI(prefix);
      triggerHaptic();
    });
  }

  safeOn(iconBtn, 'click', () => {
    if (!tray) return;
    tray.style.display = tray.style.display === 'none' ? 'block' : 'none';
    triggerHaptic();
  });

  if (customInput) {
    customInput.addEventListener('input', () => {
      st.icon = customInput.value.trim();
      renderGroupCustomizerUI(prefix);
    });
  }

  safeOn(resetBtn, 'click', () => {
    st.icon = '';
    if (customInput) customInput.value = '';
    renderGroupCustomizerUI(prefix);
    triggerHaptic();
  });

  if (typeGrid) {
    typeGrid.addEventListener('click', (e) => {
      const card = e.target.closest('.group-type-card[data-group-type]');
      if (!card) return;
      st.groupType = sanitizeGroupType(card.getAttribute('data-group-type'));
      if (st.groupType !== 'trip') {
        st.tripDatesEnabled = false;
      }
      renderGroupCustomizerUI(prefix);
      triggerHaptic();
    });
  }

  if (tripToggle) {
    tripToggle.addEventListener('change', () => {
      st.tripDatesEnabled = tripToggle.checked;
      if (st.tripDatesEnabled && !st.tripStart) {
        st.tripStart = new Date().toISOString().split('T')[0];
      }
      renderGroupCustomizerUI(prefix);
      triggerHaptic();
    });
  }

  if (startInp) {
    startInp.addEventListener('change', () => { st.tripStart = startInp.value; });
    startInp.addEventListener('input', () => { st.tripStart = startInp.value; });
  }
  if (endInp) {
    endInp.addEventListener('change', () => { st.tripEnd = endInp.value; });
    endInp.addEventListener('input', () => { st.tripEnd = endInp.value; });
  }
}

bindGroupCustomizer('create');
bindGroupCustomizer('edit');

let renameTargetGroupId = null;

function openRenameGroupModal(groupId) {
  renameTargetGroupId = groupId || state.activeGroupId || currentActionGroupId;
  if (!renameTargetGroupId) return;

  let targetGroup = null;
  if (state.currentGroupData && state.currentGroupData.group && state.currentGroupData.group.id === renameTargetGroupId) {
    targetGroup = state.currentGroupData.group;
  } else if (state.groups) {
    targetGroup = state.groups.find((x) => x.id === renameTargetGroupId) || null;
  }
  const currentName = targetGroup ? targetGroup.name : '';

  if (el.inputRenameGroupName) {
    el.inputRenameGroupName.value = (currentName && currentName !== '(syncing...)') ? currentName : '';
  }
  resetGroupCustomizer('edit', targetGroup);
  closeModal('modal-group-actions');
  closeModal('modal-group-info');
  openModal('modal-rename-group');
}
window.openRenameGroupModal = openRenameGroupModal;

safeOn(el.btnRenameGroup, 'click', () => openRenameGroupModal(state.activeGroupId));
safeOn(el.btnSheetRename, 'click', () => openRenameGroupModal(currentActionGroupId));

safeOn(el.formRenameGroup, 'submit', async (e) => {
  e.preventDefault();
  const newName = el.inputRenameGroupName ? el.inputRenameGroupName.value.trim() : '';
  if (!newName) {
    alert('Please enter a valid group name.');
    return;
  }
  if (newName.toLowerCase() === '(syncing...)') {
    alert('Please enter a descriptive group name.');
    return;
  }

  const meta = getGroupCustomizerMeta('edit');
  if (meta.groupType === 'trip' && meta.tripStart && meta.tripEnd && meta.tripEnd < meta.tripStart) {
    showToast('Trip end date cannot be before start date');
    return;
  }

  const targetGid = renameTargetGroupId || state.activeGroupId;
  if (!targetGid) return;

  const existing = (state.currentGroupData && state.currentGroupData.group && state.currentGroupData.group.id === targetGid)
    ? state.currentGroupData.group
    : (state.groups || []).find((x) => x.id === targetGid);
  const nameChanged = !existing || existing.name !== newName;

  closeModal('modal-rename-group');
  showToast('Saving group settings...');

  let ok = true;
  if (nameChanged) {
    const res = await fetchApi(`/api/groups/${targetGid}`, {
      method: 'PUT',
      body: JSON.stringify({ name: newName }),
    });
    ok = Boolean(res && res.success !== false);
  }
  const metaRes = await fetchApi(`/api/groups/${targetGid}/meta`, {
    method: 'PUT',
    body: JSON.stringify(meta),
  });
  ok = ok && Boolean(metaRes && metaRes.success !== false);

  if (ok) {
    showToast(`✅ Group "${newName}" updated!`);
    await refreshData();
    if (state.activeGroupId === targetGid) {
      await loadGroupDetail(targetGid, false);
    }
  } else {
    showToast('Failed to update group settings');
  }
});

// -------------------------------------------------------------
// 10. Splitwise CSV Import & Export
// -------------------------------------------------------------

safeOn(el.btnImportCsvHome, 'click', () => openModal('modal-import-csv'));
safeOn(el.btnImportCsvDetail, 'click', () => {
  if (state.currentGroupData && state.currentGroupData.group) {
    el.csvGroupName.value = state.currentGroupData.group.name;
  }
  openModal('modal-import-csv');
});

// 1-Tap Quick Import from downloads/export.csv
safeOn(el.btnQuickImportDownloads, 'click', async () => {
  closeModal('modal-import-csv');
  showToast('Importing export.csv...');

  const res = await fetchApi('/api/groups/import-csv', {
    method: 'POST',
    body: JSON.stringify({
      useLocalFile: true,
      groupId: state.activeGroupId || null,
      groupName: el.csvGroupName.value || 'Flat Expenses',
    }),
  });

  if (res && res.success) {
    showToast(`Successfully imported ${res.importedCount} expenses!`);
    await refreshData();
    if (res.groupId) openGroupDetail(res.groupId);
  } else {
    alert('Import failed: ' + ((res && res.error) || 'Check that export.csv exists in Downloads'));
  }
});

// Manual File Picker Import
safeOn(el.btnRunCsvImport, 'click', async () => {
  const file = el.csvFileInput.files[0];
  if (!file) {
    alert('Please select a .csv file to import.');
    return;
  }

  const reader = new FileReader();
  reader.onload = async (e) => {
    const csv = e.target.result;
    closeModal('modal-import-csv');
    showToast('Processing CSV...');

    const res = await fetchApi('/api/groups/import-csv', {
      method: 'POST',
      body: JSON.stringify({
        csv,
        groupId: state.activeGroupId || null,
        groupName: el.csvGroupName.value || file.name.replace('.csv', ''),
      }),
    });

    if (res && res.success) {
      showToast(`Imported ${res.importedCount} transactions!`);
      await refreshData();
      if (res.groupId) openGroupDetail(res.groupId);
    } else {
      alert('CSV import error: ' + ((res && res.error) || 'Invalid format'));
    }
  };
  reader.readAsText(file);
});

// Export CSV
safeOn(el.btnExportCsv, 'click', async () => {
  if (!state.activeGroupId) return;
  showToast('Generating Splitwise CSV...');

  const csv = await fetchApi(`/api/groups/${state.activeGroupId}/export-csv`);
  if (csv && typeof csv === 'string') {
    const groupName = (state.currentGroupData && state.currentGroupData.group && state.currentGroupData.group.name) || 'group';
    const filename = `splitwise_${groupName.toLowerCase().replace(/[^a-z0-9]/g, '_')}_export.csv`;
    saveTextExportFile(filename, 'text/csv;charset=utf-8;', csv, 'CSV');
  } else {
    alert('Export failed.');
  }
});

// -------------------------------------------------------------
// 11. In-App QR Scanner & QR Code Dialogs
// -------------------------------------------------------------

function triggerQrScan() {
  triggerHaptic();
  if (isNativeApp && window.AndroidBridge && window.AndroidBridge.scanQrCode) {
    window.AndroidBridge.scanQrCode();
  } else {
    // Web camera / manual fallback
    const id = prompt('Enter Group ID to join (or scan using Android camera):');
    if (id && id.trim()) {
      fetchApi('/api/groups/join', {
        method: 'POST',
        body: JSON.stringify({ groupId: id.trim() }),
      }).then((res) => {
        if (res && res.success) {
          refreshData();
          openGroupDetail(id.trim());
        }
      });
    }
  }
}

window.triggerQrScan = triggerQrScan;

safeOn(el.btnHeaderScanQr, 'click', triggerQrScan);
safeOn(el.btnScanQrJoin, 'click', () => {
  closeModal('modal-join-group');
  triggerQrScan();
});

safeOn(el.btnShowGroupQr, 'click', () => {
  if (state.currentGroupData && state.currentGroupData.group) {
    renderGroupQrCode(state.currentGroupData.group);
    openModal('modal-group-qr');
  }
});

safeOn(el.btnModalCopyInviteLink, 'click', () => {
  const grp = (state.currentGroupData && state.currentGroupData.group)
    || (state.groups || []).find((g) => g.id === state.activeGroupId);
  if (grp) {
    const link = buildRemoteInviteLink(grp);
    navigator.clipboard.writeText(link);
    showToast(state.cloudConfig && state.cloudConfig.enabled
      ? 'Cloud Invite Link copied (share via WhatsApp/Telegram)!'
      : 'Invite Link copied!');
  }
});

safeOn(el.btnModalCopyGid, 'click', () => {
  if (state.activeGroupId) {
    navigator.clipboard.writeText(state.activeGroupId);
    showToast('Group ID copied');
  }
});

safeOn(el.btnCopyGroupId, 'click', () => {
  if (state.activeGroupId) {
    navigator.clipboard.writeText(state.activeGroupId);
    showToast('Group ID copied');
  }
});

// -------------------------------------------------------------
// 12. Search & Category Filter Chips
// -------------------------------------------------------------

if (el.expenseSearchInput) {
  let searchDebounceTimer = null;
  el.expenseSearchInput.addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(() => {
      if (state.currentGroupData) {
        renderExpensesList(state.currentGroupData.expenses || [], state.currentGroupData.members || []);
      }
    }, 80);
  });
}

if (el.categoryFilterChips && !el.categoryFilterChips.dataset.delegatedBound) {
  el.categoryFilterChips.dataset.delegatedBound = '1';
  el.categoryFilterChips.addEventListener('click', (e) => {
    const chip = e.target.closest('.filter-chip[data-cat]');
    if (!chip) return;
    el.categoryFilterChips.querySelectorAll('.filter-chip').forEach((c) => c.classList.remove('active'));
    chip.classList.add('active');
    state.categoryFilter = chip.getAttribute('data-cat') || 'ALL';
    if (state.currentGroupData) {
      renderExpensesList(state.currentGroupData.expenses || [], state.currentGroupData.members || []);
    }
  });
}

// -------------------------------------------------------------
// 13. Create & Join Group Forms & Profile
// -------------------------------------------------------------

// First-Time Registration Handler
safeOn(el.formWelcomeRegister, 'submit', async (e) => {
  e.preventDefault();
  const name = el.inputWelcomeName.value.trim();
  if (!name) return;

  closeModal('modal-welcome-register');
  if (isNativeApp && window.AndroidBridge && window.AndroidBridge.setDeviceName) {
    window.AndroidBridge.setDeviceName(name);
  } else {
    await fetchApi('/api/device/name', {
      method: 'POST',
      body: JSON.stringify({ name }),
    });
  }
  localStorage.setItem('splitwise_p2p_registered_name', name);
  if (state.info) {
    state.info.deviceName = name;
    state.info.nameConfigured = true;
  }
  if (el.membersListContainer) el.membersListContainer.dataset.renderSig = '';
  if (el.expensesListContainer) el.expensesListContainer.dataset.renderSig = '';
  if (el.totalTabContainer) el.totalTabContainer.dataset.renderSig = '';
  if (el.createYourName) el.createYourName.value = name;
  if (el.joinYourName) el.joinYourName.value = name;
  renderInfo();
  showToast(`Welcome, ${name}! Your profile is ready.`);
  await refreshData();
});

safeOn(el.formProfileName, 'submit', async (e) => {
  e.preventDefault();
  const newName = el.inputProfileName ? el.inputProfileName.value.trim() : '';
  if (!newName) return;

  closeModal('modal-profile');
  if (isNativeApp && window.AndroidBridge && window.AndroidBridge.setDeviceName) {
    window.AndroidBridge.setDeviceName(newName);
  } else {
    await fetchApi('/api/device/name', {
      method: 'POST',
      body: JSON.stringify({ name: newName }),
    });
  }
  localStorage.setItem('splitwise_p2p_registered_name', newName);
  if (state.info) {
    state.info.deviceName = newName;
    state.info.nameConfigured = true;
  }
  if (el.membersListContainer) el.membersListContainer.dataset.renderSig = '';
  if (el.expensesListContainer) el.expensesListContainer.dataset.renderSig = '';
  if (el.totalTabContainer) el.totalTabContainer.dataset.renderSig = '';
  if (el.createYourName) el.createYourName.value = newName;
  if (el.joinYourName) el.joinYourName.value = newName;
  renderInfo();
  showToast(`Profile name updated to "${newName}"!`);
  await refreshData();
  if (state.activeGroupId) {
    loadGroupDetail(state.activeGroupId, false);
  }
});

if (el.csvFileInput) {
  el.csvFileInput.addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) {
      if (el.csvFileStatus) {
        el.csvFileStatus.textContent = `✅ ${file.name} (${(file.size / 1024).toFixed(1)} KB)`;
      }
      if (el.csvGroupName && (!el.csvGroupName.value || el.csvGroupName.value === 'Flat Expenses')) {
        el.csvGroupName.value = file.name.replace(/\.[^/.]+$/, '');
      }
    }
  });
}

function populateCreateGroupNearbyPeers() {
  const container = document.getElementById('create-group-nearby-list');
  if (!container) return;
  const peers = (state.info && state.info.peers) || [];

  if (peers.length === 0) {
    container.innerHTML = `
      <div style="font-size: 0.8rem; color: var(--text-muted); text-align: center; padding: 10px;">
        No nearby friends discovered yet. Keep SettleMint open on both phones to discover automatically!
      </div>
    `;
    return;
  }

  container.innerHTML = peers.map((p, idx) => {
    const pName = p.name || 'Nearby Friend';
    const initial = (pName[0] || '👤').toUpperCase();
    return `
      <label class="nearby-peer-pick-item" for="peer-pick-${idx}">
        <div style="display: flex; align-items: center; gap: 10px;">
          <div class="group-avatar" style="width: 30px; height: 30px; font-size: 0.8rem; border-radius: 8px;">${escapeHtml(initial)}</div>
          <div>
            <div style="font-size: 0.88rem; font-weight: 600;">${escapeHtml(pName)}</div>
            <div style="font-size: 0.72rem; color: var(--text-dim);">${escapeHtml(p.type || 'Mesh')}</div>
          </div>
        </div>
        <input type="checkbox" id="peer-pick-${idx}" name="createGroupPeer" value="${escapeHtml(JSON.stringify({ name: pName, deviceId: p.deviceId || p.id || '' }))}">
      </label>
    `;
  }).join('');
}
window.populateCreateGroupNearbyPeers = populateCreateGroupNearbyPeers;

let pendingCreateGuests = [];

function generateGuestDeviceId() {
  if (window.crypto && typeof window.crypto.randomUUID === 'function') {
    return `offline_${window.crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`;
  }
  if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(5);
    window.crypto.getRandomValues(bytes);
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `offline_${hex}`;
  }
  return `offline_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function renderCreateGroupGuests() {
  if (!el.createGroupGuestList) return;
  if (pendingCreateGuests.length === 0) {
    el.createGroupGuestList.innerHTML = '';
    return;
  }
  el.createGroupGuestList.innerHTML = pendingCreateGuests
    .map((guest, idx) => `
      <span class="guest-chip">
        <span class="guest-chip-name">${escapeHtml(guest.name)}</span>
        <button type="button" class="guest-chip-remove" data-remove-guest-idx="${idx}" aria-label="Remove ${escapeHtml(guest.name)}">&times;</button>
      </span>
    `)
    .join('');
}

function resetCreateGroupGuests() {
  pendingCreateGuests = [];
  if (el.createGuestNameInput) el.createGuestNameInput.value = '';
  renderCreateGroupGuests();
}
window.resetCreateGroupGuests = resetCreateGroupGuests;

function addCreateGroupGuest(silentWhenEmpty = false) {
  if (!el.createGuestNameInput) return false;
  const rawName = el.createGuestNameInput.value.trim();
  if (!rawName) {
    if (!silentWhenEmpty) showToast('Enter a guest name first');
    return false;
  }
  const lower = rawName.toLowerCase();
  if (pendingCreateGuests.some((g) => g.name.toLowerCase() === lower)) {
    if (!silentWhenEmpty) showToast(`Guest "${rawName}" is already added`);
    el.createGuestNameInput.value = '';
    return false;
  }
  pendingCreateGuests.push({
    name: rawName,
    deviceId: generateGuestDeviceId(),
    isGuest: true,
  });
  el.createGuestNameInput.value = '';
  renderCreateGroupGuests();
  triggerHaptic();
  return true;
}

safeOn(el.btnAddCreateGuest, 'click', () => {
  addCreateGroupGuest(false);
  if (el.createGuestNameInput) el.createGuestNameInput.focus();
});

if (el.createGuestNameInput) {
  el.createGuestNameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addCreateGroupGuest(false);
    }
  });
}

if (el.createGroupGuestList) {
  el.createGroupGuestList.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-remove-guest-idx]');
    if (!btn) return;
    const idx = parseInt(btn.dataset.removeGuestIdx, 10);
    if (!isNaN(idx) && idx >= 0 && idx < pendingCreateGuests.length) {
      pendingCreateGuests.splice(idx, 1);
      renderCreateGroupGuests();
      triggerHaptic();
    }
  });
}

safeOn(el.formCreateGroup, 'submit', async (e) => {
  e.preventDefault();
  const name = el.createGroupName.value.trim();
  const yourName = el.createYourName.value.trim();
  const meta = getGroupCustomizerMeta('create');
  if (meta.groupType === 'trip' && meta.tripStart && meta.tripEnd && meta.tripEnd < meta.tripStart) {
    showToast('Trip end date cannot be before start date');
    return;
  }

  // Auto-add a guest if the user typed a name and tapped Create Group directly
  addCreateGroupGuest(true);

  const selectedPeers = [];
  document.querySelectorAll('input[name="createGroupPeer"]:checked').forEach((cb) => {
    try {
      selectedPeers.push(JSON.parse(cb.value));
    } catch (_) {}
  });

  const guestsToAdd = pendingCreateGuests.map((g) => ({
    name: g.name,
    deviceId: g.deviceId,
    isGuest: true,
  }));
  const initialMembers = [...selectedPeers, ...guestsToAdd];

  closeModal('modal-create-group');
  const res = await fetchApi('/api/groups', {
    method: 'POST',
    body: JSON.stringify({ name, yourName, initialMembers, meta }),
  });

  if (res && res.id) {
    await fetchApi(`/api/groups/${res.id}/meta`, {
      method: 'PUT',
      body: JSON.stringify(meta),
    });
    resetCreateGroupGuests();
    resetGroupCustomizer('create');
    if (el.createGroupName) el.createGroupName.value = '';
    const totalCount = initialMembers.length + 1;
    const guestNote = guestsToAdd.length > 0 ? ` (${guestsToAdd.length} guest${guestsToAdd.length === 1 ? '' : 's'})` : '';
    const memberMsg = initialMembers.length > 0 ? ` with ${totalCount} members${guestNote}` : '';
    showToast(`Group "${name}" created${memberMsg}!`);
    await refreshData();
    openGroupDetail(res.id);

    // Send instant invite to real nearby peers only (skip guest/offline slots)
    for (const p of selectedPeers) {
      const devId = p.deviceId || '';
      if (devId && !p.isGuest && !devId.startsWith('offline_') && !devId.startsWith('dev_')) {
        fetchApi(`/api/groups/${res.id}/invite`, {
          method: 'POST',
          body: JSON.stringify({ groupName: name, targetDeviceId: devId }),
        });
      }
    }
  }
});

function expandSupabaseUrlParam(rawU) {
  const u = (rawU || '').trim();
  if (!u) return '';
  if (!/^https?:\/\//i.test(u) && !u.includes('.')) {
    return `https://${u}.supabase.co`;
  }
  if (!/^https?:\/\//i.test(u)) {
    return `https://${u}`;
  }
  return u;
}

function parseInviteInput(rawText) {
  const txt = (rawText || '').trim();
  const out = { groupId: txt, groupName: '', sbUrl: '', sbKey: '' };
  if (txt.startsWith('splitwise://')) {
    out.groupId = '';
    try {
      const qIdx = txt.indexOf('?');
      if (qIdx !== -1) {
        const params = new URLSearchParams(txt.slice(qIdx + 1));
        if (params.get('gid')) out.groupId = params.get('gid').trim();
        if (params.get('name')) out.groupName = params.get('name').trim();
        const rawUrl = params.get('sbUrl') || params.get('u') || '';
        const rawKey = params.get('sbKey') || params.get('k') || '';
        if (rawUrl) out.sbUrl = expandSupabaseUrlParam(rawUrl);
        if (rawKey) out.sbKey = rawKey.trim();
      }
    } catch (_) {}
  }
  return out;
}

async function previewJoinGroupInCloud() {
  const raw = el.joinGroupId ? el.joinGroupId.value.trim() : '';
  if (!raw) return;

  const parsed = parseInviteInput(raw);
  if (el.joinGroupId && parsed.groupId !== raw) {
    el.joinGroupId.value = parsed.groupId;
  }

  // If link carried Supabase credentials and cloud isn't configured yet, configure automatically
  if (parsed.sbUrl && parsed.sbKey && (!state.cloudConfig || !state.cloudConfig.enabled)) {
    showToast('Configuring Supabase Cloud Sync from invite link...');
    await fetchApi('/api/addon/supabase', {
      method: 'POST',
      body: JSON.stringify({ enabled: true, url: parsed.sbUrl, anonKey: parsed.sbKey }),
    });
    await loadMongoStatus();
  }

  if (!parsed.groupId) return;

  if (el.joinPreviewGroupName) el.joinPreviewGroupName.textContent = 'Checking cloud...';
  if (el.joinPreviewMeta) el.joinPreviewMeta.textContent = '';
  if (el.joinClaimMemberWrap) el.joinClaimMemberWrap.style.display = 'none';
  if (el.joinRemotePreview) el.joinRemotePreview.style.display = 'block';

  const preview = await fetchApi(`/api/addon/supabase/preview?groupId=${encodeURIComponent(parsed.groupId)}`);
  if (preview && preview.found && preview.group) {
    if (el.joinPreviewGroupName) el.joinPreviewGroupName.textContent = `✅ ${preview.group.name}`;
    const members = preview.members || [];
    if (el.joinPreviewMeta) {
      el.joinPreviewMeta.textContent = `${members.length} member(s) already in this group`;
    }
    if (el.joinClaimMemberWrap && el.joinClaimMemberSelect) {
      const myDevId = state.info && state.info.deviceId;
      const claimable = members.filter((m) => !myDevId || m.device_id !== myDevId);
      if (claimable.length > 0) {
        el.joinClaimMemberSelect.innerHTML =
          '<option value="">➕ Join as a new member</option>' +
          claimable.map((m) => {
            const isGuestSlot = Boolean(m.device_id && m.device_id.startsWith('offline_'));
            const isOfflineSlot = !m.device_id || m.device_id.startsWith('dev_') || isGuestSlot;
            const slotSuffix = isGuestSlot ? ' (guest)' : (isOfflineSlot ? ' (offline slot)' : '');
            return `<option value="${escapeHtml(m.id)}">🔗 I am ${escapeHtml(m.name)}${slotSuffix}</option>`;
          }).join('');
        el.joinClaimMemberWrap.style.display = 'block';
      } else {
        el.joinClaimMemberWrap.style.display = 'none';
      }
    }
  } else {
    if (el.joinPreviewGroupName) {
      el.joinPreviewGroupName.textContent = parsed.groupName ? `Group: ${parsed.groupName}` : 'Local / Mesh Join';
    }
    if (el.joinPreviewMeta) {
      el.joinPreviewMeta.textContent = (preview && preview.error)
        ? preview.error
        : 'Will sync when connected to nearby mesh or Supabase.';
    }
    if (el.joinClaimMemberWrap) el.joinClaimMemberWrap.style.display = 'none';
  }
}

safeOn(el.btnPreviewRemoteGroup, 'click', previewJoinGroupInCloud);
if (el.joinGroupId) {
  el.joinGroupId.addEventListener('change', () => {
    const val = el.joinGroupId.value.trim();
    if (val.startsWith('splitwise://') || (val.length >= 32 && state.cloudConfig && state.cloudConfig.enabled)) {
      previewJoinGroupInCloud();
    }
  });
}

safeOn(el.formJoinGroup, 'submit', async (e) => {
  e.preventDefault();
  const parsed = parseInviteInput(el.joinGroupId.value);
  const groupId = parsed.groupId;
  const yourName = el.joinYourName.value.trim();
  const claimMemberId = (el.joinClaimMemberWrap && el.joinClaimMemberWrap.style.display !== 'none' && el.joinClaimMemberSelect)
    ? el.joinClaimMemberSelect.value
    : '';

  if (parsed.sbUrl && parsed.sbKey && (!state.cloudConfig || !state.cloudConfig.enabled)) {
    await fetchApi('/api/addon/supabase', {
      method: 'POST',
      body: JSON.stringify({ enabled: true, url: parsed.sbUrl, anonKey: parsed.sbKey }),
    });
    await loadMongoStatus();
  }

  closeModal('modal-join-group');
  if (el.joinRemotePreview) el.joinRemotePreview.style.display = 'none';
  if (el.joinClaimMemberSelect) el.joinClaimMemberSelect.innerHTML = '';

  showToast('Joining & syncing group...');
  const res = await fetchApi('/api/groups/join', {
    method: 'POST',
    body: JSON.stringify({
      groupId,
      groupName: parsed.groupName || '',
      yourName,
      claimMemberId,
    }),
  });

  if (res && res.success) {
    showToast('Joined group & synced!');
    await refreshData();
    openGroupDetail(groupId);
  } else {
    showToast((res && res.error) || 'Failed to join group');
  }
});

safeOn(el.formManualPeer, 'submit', async (e) => {
  e.preventDefault();
  const host = el.peerHost.value.trim();
  const port = parseInt(el.peerPort.value, 10);

  closeModal('modal-manual-peer');
  const res = await fetchApi('/api/peers/connect', {
    method: 'POST',
    body: JSON.stringify({ host, port }),
  });

  if (res) {
    showToast(res.message || 'Connecting to peer...');
    setTimeout(refreshData, 2000);
  }
});

// Detail Tabs
function switchDetailTab(targetTab, animDir = null) {
  let activeTabEl = null;
  document.querySelectorAll('.tabs .tab').forEach((t) => {
    if (t.getAttribute('data-tab') === targetTab) {
      t.classList.add('active');
      activeTabEl = t;
    } else {
      t.classList.remove('active');
    }
  });

  if (activeTabEl && typeof activeTabEl.scrollIntoView === 'function') {
    try {
      activeTabEl.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
    } catch (_) {}
  }

  state.activeDetailTab = targetTab;
  const panes = {
    expenses: el.tabContentExpenses,
    balances: el.tabContentBalances,
    members: el.tabContentMembers,
    total: el.tabContentTotal,
  };
  Object.entries(panes).forEach(([name, pane]) => {
    if (!pane) return;
    pane.classList.remove('tab-pane-anim-next', 'tab-pane-anim-prev');
    if (name === targetTab) {
      pane.style.display = 'block';
      if (animDir === 'next') pane.classList.add('tab-pane-anim-next');
      else if (animDir === 'prev') pane.classList.add('tab-pane-anim-prev');
    } else {
      pane.style.display = 'none';
    }
  });

  updateFabVisibility();

  if (state.currentGroupData) {
    const data = state.currentGroupData;
    if (targetTab === 'expenses') {
      renderExpensesList(data.expenses || [], data.members || []);
    } else if (targetTab === 'balances') {
      renderBalancesAndSettlements(
        data.balances || {},
        data.settlements || [],
        data.members || [],
        data.expenses || [],
        data.simplifiedSettlements || null
      );
      if (data.group && data.group.id) loadRecurringExpenses(data.group.id);
    } else if (targetTab === 'members') {
      renderMembersList(data.members || [], data.group ? data.group.id : state.activeGroupId);
      if (data.group) renderGroupQrCode(data.group);
    } else if (targetTab === 'total') {
      renderTotalTab(data.expenses || [], data.members || [], data.balances || {});
    }
  }
}
window.switchDetailTab = switchDetailTab;

document.querySelectorAll('.tabs .tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    const targetTab = tab.getAttribute('data-tab');
    switchDetailTab(targetTab);
  });
});

// -------------------------------------------------------------
// Dedicated Chat View & Direct 1-on-1 Nearby Mesh Messaging
// -------------------------------------------------------------

function getDirectChatId(dev1, dev2) {
  if (!dev1) dev1 = '';
  if (!dev2) dev2 = '';
  return dev1 < dev2 ? `dm_${dev1}_${dev2}` : `dm_${dev2}_${dev1}`;
}
window.getDirectChatId = getDirectChatId;

function initChatView(preferredConvId) {
  const chipsContainer = document.getElementById('chat-conversation-chips');
  const emptyState = document.getElementById('main-chat-empty-conversations');
  const chatWrapper = document.getElementById('main-chat-wrapper');
  const countBadge = document.getElementById('chat-picker-count');

  const groups = state.groups || [];
  const peers = (state.info && state.info.peers) || [];
  const myDeviceId = (state.info && state.info.deviceId) || '';

  const validPeers = peers.filter((p) => p.deviceId && p.deviceId !== myDeviceId);
  const totalConvs = groups.length + validPeers.length;

  if (countBadge) countBadge.textContent = `${totalConvs} available`;

  if (totalConvs === 0) {
    if (chipsContainer) chipsContainer.innerHTML = '';
    if (emptyState) emptyState.style.display = 'block';
    if (chatWrapper) chatWrapper.style.display = 'none';
    const titleEl = document.getElementById('main-chat-header-title');
    const statusEl = document.getElementById('main-chat-header-status');
    if (titleEl) titleEl.textContent = 'No Conversations';
    if (statusEl) statusEl.textContent = 'Create a group or discover nearby peers';
    return;
  }

  if (emptyState) emptyState.style.display = 'none';
  if (chatWrapper) chatWrapper.style.display = 'flex';

  let selectedId = preferredConvId;
  if (!selectedId) {
    if (state.activeChatConversationId) {
      const isGroup = groups.some((g) => g.id === state.activeChatConversationId);
      const isPeer = validPeers.some((p) => getDirectChatId(myDeviceId, p.deviceId) === state.activeChatConversationId);
      if (isGroup || isPeer) selectedId = state.activeChatConversationId;
    }
  }

  if (!selectedId) {
    if (state.activeGroupId && groups.some((g) => g.id === state.activeGroupId)) {
      selectedId = state.activeGroupId;
    } else if (groups.length > 0) {
      selectedId = groups[0].id;
    } else if (validPeers.length > 0) {
      selectedId = getDirectChatId(myDeviceId, validPeers[0].deviceId);
    }
  }

  renderChatConversationChips(selectedId);
}
window.initChatView = initChatView;

function renderChatConversationChips(selectedConvId, autoSelect = true) {
  const chipsContainer = document.getElementById('chat-conversation-chips');
  if (!chipsContainer) return;

  const groups = state.groups || [];
  const peers = (state.info && state.info.peers) || [];
  const myDeviceId = (state.info && state.info.deviceId) || '';
  const validPeers = peers.filter((p) => p.deviceId && p.deviceId !== myDeviceId);

  // Sort online first ONLY when explicitly opening Chat view so reading DMs never shifts chips unexpectedly
  const sortedPeers = [...validPeers].sort((a, b) => {
    const aOn = getPeerPresenceInfo(a).isOnline ? 1 : 0;
    const bOn = getPeerPresenceInfo(b).isOnline ? 1 : 0;
    return bOn - aOn;
  });

  const chipSig = [
    ...groups.map((g) => `G:${g.id}:${g.name}:${getConvUnreadCount(g.id)}`),
    ...sortedPeers.map((p) => {
      const dmId = getDirectChatId(myDeviceId, p.deviceId);
      return `P:${p.deviceId}:${p.name || ''}:${getConvUnreadCount(dmId)}`;
    }),
  ].join('|');

  if (!autoSelect && chipsContainer.dataset.chipSig === chipSig) {
    updateActiveDirectChatHeaderStatus();
    return;
  }
  chipsContainer.dataset.chipSig = chipSig;

  let html = '';

  // 1. Groups
  groups.forEach((g) => {
    const isSelected = g.id === selectedConvId;
    const unread = getConvUnreadCount(g.id);
    const vis = getGroupVisual(g);
    const badge = unread > 0 ? `<span class="chip-unread-badge">${unread > 99 ? '99+' : unread}</span>` : '';
    html += `
      <div class="chat-conv-chip ${isSelected ? 'active' : ''}" 
           data-conv-id="${escapeHtml(g.id)}" 
           data-conv-type="GROUP"
           data-conv-title="${escapeHtml(g.name)}">
        <span>${escapeHtml(vis.icon)}</span>
        <span>${escapeHtml(g.name)}</span>
        ${badge}
      </div>
    `;
  });

  // 2. Discovered Nearby & Cloud Peers
  sortedPeers.forEach((p) => {
    const pName = p.name || 'Nearby Friend';
    const dmId = getDirectChatId(myDeviceId, p.deviceId);
    const isSelected = dmId === selectedConvId;
    const flags = getPeerPresenceInfo(p);
    const dotClass = flags.isOnline ? 'status-dot-tiny' : 'status-dot-tiny offline';
    const tagIcon = (flags.isCloud && !flags.isNearbyOnline) ? '☁️' : '👤';
    const unread = getConvUnreadCount(dmId);
    const badge = unread > 0 ? `<span class="chip-unread-badge">${unread > 99 ? '99+' : unread}</span>` : '';
    html += `
      <div class="chat-conv-chip ${isSelected ? 'active' : ''}" 
           data-conv-id="${escapeHtml(dmId)}" 
           data-conv-type="DIRECT"
           data-conv-title="${escapeHtml(pName)}">
        <span class="${dotClass}"></span>
        <span>${tagIcon}</span>
        <span>${escapeHtml(pName)}</span>
        ${badge}
      </div>
    `;
  });

  chipsContainer.innerHTML = html;
  if (!chipsContainer.dataset.delegatedBound) {
    chipsContainer.dataset.delegatedBound = '1';
    chipsContainer.addEventListener('click', (e) => {
      const chip = e.target.closest('.chat-conv-chip[data-conv-id]');
      if (chip) {
        selectChatConversation(chip.dataset.convId || '', chip.dataset.convType || 'GROUP', chip.dataset.convTitle || '');
      }
    });
  }

  if (!autoSelect) {
    updateActiveDirectChatHeaderStatus();
    return;
  }

  if (selectedConvId) {
    const grp = groups.find((g) => g.id === selectedConvId);
    if (grp) {
      selectChatConversation(grp.id, 'GROUP', grp.name, false, true);
      return;
    }
    const peer = validPeers.find((p) => getDirectChatId(myDeviceId, p.deviceId) === selectedConvId);
    if (peer) {
      selectChatConversation(selectedConvId, 'DIRECT', peer.name || 'Nearby Friend', false, true);
      return;
    }
  }
}
window.renderChatConversationChips = renderChatConversationChips;

function updateActiveDirectChatHeaderStatus() {
  const myDeviceId = (state.info && state.info.deviceId) || '';
  const peers = (state.info && state.info.peers) || [];

  // Update DM chip status dots live without rebuilding chips
  document.querySelectorAll('#chat-conversation-chips .chat-conv-chip[data-conv-type="DIRECT"]').forEach((chip) => {
    const dmId = chip.getAttribute('data-conv-id');
    const peer = peers.find((p) => p.deviceId && getDirectChatId(myDeviceId, p.deviceId) === dmId);
    const dot = chip.querySelector('.status-dot-tiny');
    if (dot && peer) {
      const flags = getPeerPresenceInfo(peer);
      dot.className = flags.isOnline ? 'status-dot-tiny' : 'status-dot-tiny offline';
    }
  });

  if (state.activeChatConversationType !== 'DIRECT' || !state.activeChatConversationId) return;
  const statusEl = document.getElementById('main-chat-header-status');
  if (!statusEl) return;

  const peer = peers.find((p) => p.deviceId && getDirectChatId(myDeviceId, p.deviceId) === state.activeChatConversationId);
  const flags = getPeerPresenceInfo(peer);

  if (flags.isNearbyOnline && flags.isCloudOnline) {
    statusEl.innerHTML = `<span class="status-dot-tiny"></span> <span>Online • Nearby Mesh &amp; Cloud</span>`;
  } else if (flags.isNearbyOnline) {
    statusEl.innerHTML = `<span class="status-dot-tiny"></span> <span>Online • Nearby P2P Mesh</span>`;
  } else if (flags.isCloudOnline) {
    statusEl.innerHTML = `<span class="status-dot-tiny"></span> <span>Online in Cloud (Live)</span>`;
  } else if (peer && peer.isCloud) {
    const seen = peer.lastSeenAt ? ` • Last seen ${escapeHtml(formatRelativeTime(peer.lastSeenAt))}` : '';
    statusEl.innerHTML = `<span class="status-dot-tiny offline"></span> <span>Offline in Cloud${seen}</span>`;
  } else {
    statusEl.innerHTML = `<span class="status-dot-tiny offline"></span> <span>Direct P2P Chat (Offline Queued)</span>`;
  }
}

function selectChatConversation(convId, convType, title, shouldRerenderChips = true, forceScrollToBottom = true) {
  state.activeChatConversationId = convId;
  state.activeChatConversationType = convType;
  state.activeChatPeerName = title;

  const titleEl = document.getElementById('main-chat-header-title');
  const avatarEl = document.getElementById('main-chat-header-avatar');
  const statusEl = document.getElementById('main-chat-header-status');
  const ledgerBtn = document.getElementById('btn-chat-view-group-ledger');

  if (titleEl) titleEl.textContent = title;
  if (avatarEl) {
    avatarEl.textContent = convType === 'GROUP' ? '👥' : (title ? title.replace(/^Android User /i, '')[0].toUpperCase() : '👤');
  }
  if (statusEl) {
    if (convType === 'GROUP') {
      const g = (state.groups || []).find((grp) => grp.id === convId);
      const count = g && g.members ? g.members.length : 0;
      statusEl.innerHTML = `<span>👥 Group Chat • ${count} members</span>`;
    } else {
      updateActiveDirectChatHeaderStatus();
    }
  }

  if (ledgerBtn) {
    if (convType === 'GROUP') {
      ledgerBtn.style.display = 'inline-flex';
      ledgerBtn.onclick = () => openGroupDetail(convId);
    } else {
      ledgerBtn.style.display = 'none';
    }
  }

  const clearBtn = document.getElementById('btn-chat-clear-messages');
  if (clearBtn) {
    clearBtn.style.display = 'inline-flex';
  }

  const timerBtn = document.getElementById('btn-chat-auto-delete');
  if (timerBtn) {
    timerBtn.style.display = 'inline-flex';
  }

  const strip = document.getElementById('chat-conversation-chips');
  document.querySelectorAll('#chat-conversation-chips .chat-conv-chip').forEach((chip) => {
    if (chip.getAttribute('data-conv-id') === convId) {
      chip.classList.add('active');
      if (forceScrollToBottom && strip) {
        const left = chip.offsetLeft - Math.max(0, (strip.clientWidth - chip.offsetWidth) / 2);
        strip.scrollTo({ left, behavior: 'smooth' });
      }
    } else {
      chip.classList.remove('active');
    }
  });

  loadConversationRetention(convId);
  loadMessages(convId, forceScrollToBottom).then(() => refreshUnreadBadges());
}
window.selectChatConversation = selectChatConversation;

function startDirectChatWithPeer(peerDeviceId, peerName) {
  const myDeviceId = (state.info && state.info.deviceId) || 'me';
  const dmId = getDirectChatId(myDeviceId, peerDeviceId);
  switchView('view-chat');
  initChatView(dmId);
}
window.startDirectChatWithPeer = startDirectChatWithPeer;

const CHAT_READ_STORAGE_KEY = 'settlemint_chat_read_v1';
let _chatReadMapCache = null;

function getChatReadMap() {
  if (_chatReadMapCache) return _chatReadMapCache;
  try {
    _chatReadMapCache = JSON.parse(localStorage.getItem(CHAT_READ_STORAGE_KEY) || '{}') || {};
  } catch (_) {
    _chatReadMapCache = {};
  }
  return _chatReadMapCache;
}

function saveChatReadMap(map) {
  _chatReadMapCache = map || {};
  try {
    localStorage.setItem(CHAT_READ_STORAGE_KEY, JSON.stringify(_chatReadMapCache));
  } catch (_) {}
}

function getVisibleConversationIds() {
  const visible = new Set();
  for (const g of (state.groups || [])) {
    if (g && g.id) visible.add(g.id);
  }
  const myDeviceId = (state.info && state.info.deviceId) || '';
  if (myDeviceId) {
    for (const p of ((state.info && state.info.peers) || [])) {
      if (p && p.deviceId && p.deviceId !== myDeviceId) {
        visible.add(getDirectChatId(myDeviceId, p.deviceId));
      }
    }
  }
  return visible;
}

function getConvUnreadCount(convId) {
  const summary = state.chatSummaries && state.chatSummaries[convId];
  if (!summary || !summary.count || !summary.lastTimestamp) return 0;
  const myDevId = (state.info && state.info.deviceId) || '';
  const readMap = getChatReadMap();
  const entry = readMap[convId];
  const lastSeenTs = (entry && entry.lastSeenTs) || '';

  if (Array.isArray(summary.tail) && summary.tail.length > 0) {
    let lastMySentTs = '';
    for (const pair of summary.tail) {
      if (Array.isArray(pair) && myDevId && pair[1] === myDevId && pair[0] > lastMySentTs) {
        lastMySentTs = pair[0];
      }
    }
    const effectiveCursor = lastMySentTs > lastSeenTs ? lastMySentTs : lastSeenTs;
    let unread = 0;
    for (const pair of summary.tail) {
      if (!Array.isArray(pair)) continue;
      const ts = pair[0] || '';
      const sender = pair[1] || '';
      if (myDevId && sender === myDevId) continue;
      if (!effectiveCursor || ts > effectiveCursor) {
        unread += 1;
      }
    }
    return unread;
  }

  if (myDevId && summary.lastSenderId === myDevId) return 0;
  if (lastSeenTs && summary.lastTimestamp <= lastSeenTs) return 0;
  return Math.max(1, summary.count - ((entry && entry.seenCount) || 0));
}

function markChatRead(convId, messagesList = null) {
  if (!convId) return;
  const readMap = getChatReadMap();
  const summary = state.chatSummaries && state.chatSummaries[convId];
  const lastMsgTs = Array.isArray(messagesList) && messagesList.length > 0
    ? (messagesList[messagesList.length - 1].timestamp || '')
    : '';
  const ts = lastMsgTs || (summary && summary.lastTimestamp) || '';
  if (!ts) return;
  const count = Array.isArray(messagesList)
    ? messagesList.length
    : ((summary && summary.count) || 0);

  const prev = readMap[convId];
  if (!prev || ts > (prev.lastSeenTs || '') || count !== prev.seenCount) {
    readMap[convId] = { lastSeenTs: ts, seenCount: count };
    saveChatReadMap(readMap);
  }
}

async function refreshUnreadBadges() {
  const summaries = await fetchApi('/api/chats/summaries');
  if (summaries && typeof summaries === 'object') {
    state.chatSummaries = summaries;
  }

  // If user is currently viewing a conversation actively, keep it marked read
  if (state.activeView === 'view-chat' && state.activeChatConversationId) {
    markChatRead(state.activeChatConversationId);
  }

  const visibleIds = getVisibleConversationIds();
  let totalUnread = 0;
  for (const convId of visibleIds) {
    totalUnread += getConvUnreadCount(convId);
  }

  const navBadge = document.getElementById('chat-nav-badge');
  if (navBadge) {
    if (totalUnread > 0) {
      navBadge.textContent = totalUnread > 99 ? '99+' : String(totalUnread);
      navBadge.style.display = 'flex';
    } else {
      navBadge.style.display = 'none';
    }
  }

  if (state.activeView === 'view-chat') {
    renderChatConversationChips(state.activeChatConversationId, false);
  }
}

function formatRetentionShort(ttlSeconds) {
  const ttl = Number(ttlSeconds) || 0;
  if (ttl <= 0) return '30d';
  if (ttl <= 3600) return '1h';
  if (ttl <= 86400) return '24h';
  if (ttl <= 604800) return '7d';
  return '30d';
}

function updateChatTimerBadges(convId, ttlSeconds) {
  const shortText = formatRetentionShort(ttlSeconds);
  const isActive = (Number(ttlSeconds) || 0) > 0;
  const mainLbl = document.getElementById('main-chat-timer-label');
  const grpLbl = document.getElementById('group-chat-timer-label');
  const mainBtn = document.getElementById('btn-chat-auto-delete');
  const grpBtn = document.getElementById('btn-group-chat-auto-delete');

  if (mainLbl && (!convId || convId === state.activeChatConversationId)) {
    mainLbl.textContent = shortText;
    if (mainBtn) mainBtn.classList.toggle('active', isActive);
  }
  if (grpLbl && (!convId || convId === state.activeGroupId)) {
    grpLbl.textContent = shortText;
    if (grpBtn) grpBtn.classList.toggle('active', isActive);
  }
}

async function loadConversationRetention(convId) {
  const targetId = convId || state.activeChatConversationId || state.activeGroupId;
  if (!targetId) return;
  const res = await fetchApi(`/api/groups/${targetId}/messages/retention`);
  const ttl = res ? (Number(res.ttlSeconds) || 0) : 0;
  state.activeChatRetention = ttl;
  updateChatTimerBadges(targetId, ttl);
}

window.openChatRetentionModal = async function() {
  const targetId = (state.activeView === 'view-chat')
    ? state.activeChatConversationId
    : state.activeGroupId;
  if (!targetId) return;

  await loadConversationRetention(targetId);
  document.querySelectorAll('#retention-options-list .retention-option-btn').forEach((btn) => {
    const val = Number(btn.getAttribute('data-ttl')) || 0;
    const isMatch = val === (state.activeChatRetention || 0);
    btn.classList.toggle('active', isMatch);
    const checkEl = btn.querySelector('.retention-check');
    if (checkEl) checkEl.textContent = isMatch ? '✓' : '';
  });
  openModal('modal-chat-retention');
};

window.applyChatRetention = async function(ttlSeconds) {
  const targetId = (state.activeView === 'view-chat')
    ? state.activeChatConversationId
    : state.activeGroupId;
  if (!targetId) return;

  triggerHaptic();
  const res = await fetchApi(`/api/groups/${targetId}/messages/retention`, {
    method: 'POST',
    body: JSON.stringify({ ttlSeconds: Number(ttlSeconds) || 0 }),
  });

  state.activeChatRetention = Number(ttlSeconds) || 0;
  updateChatTimerBadges(targetId, state.activeChatRetention);
  closeModal('modal-chat-retention');

  const label = formatRetentionShort(ttlSeconds);
  const deletedCount = res && typeof res.deleted === 'number' ? res.deleted : 0;
  showToast(
    state.activeChatRetention > 0
      ? `⏱️ Auto-delete set to ${label} (Local + Cloud)${deletedCount > 0 ? ` • Purged ${deletedCount}` : ''}`
      : '🗓️ Reset to default 30-day auto-clear (Local + Cloud)'
  );
  await loadMessages(targetId, false);
  refreshUnreadBadges();
};

window.confirmClearChatEverywhere = async function() {
  const targetId = (state.activeView === 'view-chat')
    ? state.activeChatConversationId
    : state.activeGroupId;
  if (!targetId) return;

  const confirmed = confirm(
    'Clear ALL messages for this chat on BOTH this device AND Supabase Cloud?\n\nOther online/cloud members will also lose older cloud chat history on sync.'
  );
  if (!confirmed) return;

  triggerHaptic();
  await fetchApi(`/api/groups/${targetId}/messages/clear-everywhere`, {
    method: 'POST',
  });
  closeModal('modal-chat-retention');
  showToast('☁️ Chat purged from device & cloud');
  await loadMessages(targetId, true);
  refreshUnreadBadges();
};

function getLatestButtonForContainer(containerId) {
  if (containerId === 'main-chat-messages') return document.getElementById('btn-main-chat-latest');
  return null;
}

function updateChatScrollButton(container) {
  if (!container) return;
  const btn = getLatestButtonForContainer(container.id);
  if (!btn) return;
  const distFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
  btn.classList.toggle('visible', distFromBottom > 120);
}

window.scrollChatToBottom = function(containerId) {
  const container = document.getElementById(containerId);
  if (!container) return;
  triggerHaptic();
  container.scrollTo({ top: container.scrollHeight, behavior: 'smooth' });
  const btn = getLatestButtonForContainer(containerId);
  if (btn) btn.classList.remove('visible');
};

function attachChatScrollListeners() {
  const node = document.getElementById('main-chat-messages');
  if (node && !node.dataset.scrollBound) {
    node.dataset.scrollBound = '1';
    node.addEventListener('scroll', () => updateChatScrollButton(node), { passive: true });
  }
}

// Chat Messages Logic
async function loadMessages(conversationId, forceScroll = false) {
  const targetId = conversationId || state.activeChatConversationId || state.activeGroupId;
  if (!targetId) return;

  const messages = await fetchApi(`/api/groups/${targetId}/messages`);
  const list = messages || [];

  const isViewingThisConv =
    state.activeView === 'view-chat' && state.activeChatConversationId === targetId;
  if (isViewingThisConv) {
    markChatRead(targetId, list);
  }

  renderMessages(list, 'main-chat-messages', forceScroll, targetId);
}

function formatChatDayLabel(d, todayStr, yesterdayStr) {
  if (!d || isNaN(d.getTime())) return '';
  const ds = d.toDateString();
  if (ds === todayStr) return 'Today';
  if (ds === yesterdayStr) return 'Yesterday';
  return IN_DATE_FMT.format(d);
}

function formatChatTextWithLinks(text) {
  const escaped = escapeHtml(text);
  return escaped.replace(/(https?:\/\/[^\s<>"']+)/gi, (rawUrl) => {
    const clean = rawUrl.replace(/[.,;:!?)]+$/, '');
    const trailing = rawUrl.slice(clean.length);
    return `<a href="${clean}" target="_blank" rel="noopener noreferrer" class="chat-link">${clean}</a>${trailing}`;
  });
}

function buildChatBubblesHtml(items, myDeviceId, stateRef) {
  const today = new Date();
  const todayStr = today.toDateString();
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  const yesterdayStr = yesterday.toDateString();

  const parts = [];
  for (let i = 0; i < items.length; i++) {
    const m = items[i];
    const isMine = Boolean(myDeviceId && m.sender_device_id === myDeviceId);
    const senderKey = isMine ? '__ME__' : (m.sender_device_id || m.sender_name || '');
    const dayObj = m.timestamp ? new Date(m.timestamp) : null;
    const dayKey = dayObj && !isNaN(dayObj.getTime()) ? dayObj.toDateString() : '';

    if (dayKey && dayKey !== stateRef.lastDayKey) {
      parts.push(`<div class="chat-date-divider">${escapeHtml(formatChatDayLabel(dayObj, todayStr, yesterdayStr))}</div>`);
      stateRef.lastDayKey = dayKey;
      stateRef.lastSenderKey = '';
    }

    const isConsecutive = Boolean(senderKey && senderKey === stateRef.lastSenderKey);
    stateRef.lastSenderKey = senderKey;
    const timeStr = dayObj && !isNaN(dayObj.getTime()) ? TIME_SHORT_FMT.format(dayObj) : '';

    parts.push(`
      <div class="chat-bubble ${isMine ? 'mine' : 'peer'}${isConsecutive ? ' consecutive' : ''}">
        ${isConsecutive ? '' : `<div class="chat-sender-name">${escapeHtml(isMine ? 'You' : m.sender_name)}</div>`}
        <div class="chat-text">${formatChatTextWithLinks(m.text)}</div>
        <div class="chat-time">${timeStr}</div>
      </div>
    `);
  }
  return parts.join('');
}

function renderMessages(messages, containerId = 'main-chat-messages', forceScroll = false, convId = '') {
  const container = document.getElementById(containerId);
  if (!container) return;

  const list = messages || [];
  const lastId = list.length > 0 ? String(list[list.length - 1].id || list.length) : 'empty';
  const sig = `${convId}|${list.length}|${lastId}`;

  // Skip DOM replacement & keep user's exact scroll position if nothing changed
  if (!forceScroll && container.dataset.chatSig === sig) {
    return;
  }

  const prevDistFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
  const prevScrollTop = container.scrollTop;
  const shouldScrollToBottom = forceScroll || prevDistFromBottom <= 80;

  if (list.length === 0) {
    container.dataset.chatSig = sig;
    container.dataset.chatConvId = convId;
    container.dataset.chatCount = '0';
    container.dataset.chatFirstId = '';
    container.dataset.chatPrevLastId = '';
    container.dataset.chatLastDayKey = '';
    container.dataset.chatLastSenderKey = '';
    const isDirect = state.activeChatConversationType === 'DIRECT';
    const peerName = state.activeChatPeerName || 'friend';
    container.innerHTML = `
      <div class="chat-empty-hint">
        ${isDirect
          ? `💬 Say hi to ${escapeHtml(peerName)}!<br>Messages sync peer-to-peer offline over Wi-Fi & Quick Share.`
          : '💬 No messages in this conversation yet.<br>Say hi! Messages sync peer-to-peer offline.'}
      </div>
    `;
    const btn = getLatestButtonForContainer(containerId);
    if (btn) btn.classList.remove('visible');
    return;
  }

  const myDeviceId = state.info && state.info.deviceId;
  const prevCount = parseInt(container.dataset.chatCount || '0', 10) || 0;
  const firstId = String(list[0].id || '');
  const canAppendOnly = !forceScroll
    && prevCount > 0
    && list.length > prevCount
    && container.dataset.chatConvId === convId
    && container.dataset.chatFirstId === firstId
    && String(list[prevCount - 1].id || '') === container.dataset.chatPrevLastId;

  if (canAppendOnly) {
    const cursorState = {
      lastDayKey: container.dataset.chatLastDayKey || '',
      lastSenderKey: container.dataset.chatLastSenderKey || '',
    };
    const appendHtml = buildChatBubblesHtml(list.slice(prevCount), myDeviceId, cursorState);
    if (appendHtml) {
      container.insertAdjacentHTML('beforeend', appendHtml);
    }
    container.dataset.chatSig = sig;
    container.dataset.chatCount = String(list.length);
    container.dataset.chatPrevLastId = lastId;
    container.dataset.chatLastDayKey = cursorState.lastDayKey;
    container.dataset.chatLastSenderKey = cursorState.lastSenderKey;
  } else {
    const cursorState = { lastDayKey: '', lastSenderKey: '' };
    container.innerHTML = buildChatBubblesHtml(list, myDeviceId, cursorState);
    container.dataset.chatSig = sig;
    container.dataset.chatConvId = convId;
    container.dataset.chatCount = String(list.length);
    container.dataset.chatFirstId = firstId;
    container.dataset.chatPrevLastId = lastId;
    container.dataset.chatLastDayKey = cursorState.lastDayKey;
    container.dataset.chatLastSenderKey = cursorState.lastSenderKey;
  }

  if (shouldScrollToBottom) {
    requestAnimationFrame(() => {
      container.scrollTop = container.scrollHeight;
      updateChatScrollButton(container);
    });
  } else {
    container.scrollTop = prevScrollTop;
    updateChatScrollButton(container);
  }
}

// Local Clear Chat Handler
async function confirmClearChat(convId) {
  const targetId = convId || state.activeChatConversationId || state.activeGroupId;
  if (!targetId) return;

  const confirmed = confirm("Clear chat history for this device only?\n\nThis will remove messages from your device only. Messages will not be deleted for other members or peers.");
  if (!confirmed) return;

  triggerHaptic();
  await fetchApi(`/api/groups/${targetId}/messages/clear`, {
    method: 'POST'
  });

  showToast('Chat cleared locally');
  await loadMessages(targetId);
  refreshUnreadBadges();
}
window.confirmClearChat = confirmClearChat;

window.handleClearCurrentChat = function() {
  const targetId = (state.activeView === 'view-chat') 
    ? state.activeChatConversationId 
    : state.activeGroupId;
  confirmClearChat(targetId);
};

function appendOptimisticMessage(containerId, text) {
  const container = document.getElementById(containerId);
  if (!container) return;
  const emptyHint = container.querySelector('.chat-empty-hint');
  if (emptyHint) container.innerHTML = '';

  const bubble = document.createElement('div');
  bubble.className = 'chat-bubble mine new-msg';
  const timeStr = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  bubble.innerHTML = `
    <div class="chat-sender-name">You</div>
    <div class="chat-text">${formatChatTextWithLinks(text)}</div>
    <div class="chat-time">${timeStr}</div>
  `;
  container.appendChild(bubble);
  container.scrollTop = container.scrollHeight;
  updateChatScrollButton(container);
}

// Dedicated Main Chat Send
safeOn(document.getElementById('form-main-chat-send'), 'submit', async (e) => {
  e.preventDefault();
  const input = document.getElementById('input-main-chat-text');
  if (!input || !state.activeChatConversationId) return;
  const text = input.value.trim();
  if (!text) return;

  triggerHaptic();
  input.value = '';
  appendOptimisticMessage('main-chat-messages', text);
  await fetchApi(`/api/groups/${state.activeChatConversationId}/messages`, {
    method: 'POST',
    body: JSON.stringify({ text }),
  });
  await loadMessages(state.activeChatConversationId, true);
  refreshUnreadBadges();
});

// Pending Invites Logic
async function loadPendingInvites() {
  const container = document.getElementById('pending-invites-container');
  if (!container) return;

  const invites = await fetchApi('/api/invites');
  if (!invites || invites.length === 0) {
    container.style.display = 'none';
    container.innerHTML = '';
    return;
  }

  container.style.display = 'block';
  container.innerHTML = invites.map((inv) => `
    <div class="invite-banner-card">
      <div class="invite-banner-info">
        <div style="font-weight: 700; font-size: 0.95rem; color: var(--text); margin-bottom: 2px;">
          📩 Group Invitation
        </div>
        <div style="font-size: 0.82rem; color: var(--text-muted);">
          <strong>${escapeHtml(inv.inviterName || 'A friend')}</strong> invited you to join <strong>"${escapeHtml(inv.groupName)}"</strong>
        </div>
      </div>
      <div class="invite-banner-actions">
        <button type="button" class="btn btn-primary btn-sm" data-invite-accept="${escapeHtml(inv.groupId)}" data-invite-name="${escapeHtml(inv.groupName || '')}">
          Accept & Join
        </button>
        <button type="button" class="btn btn-secondary btn-sm" data-invite-dismiss="${escapeHtml(inv.groupId)}">
          ✕
        </button>
      </div>
    </div>
  `).join('');

  if (!container.dataset.delegatedBound) {
    container.dataset.delegatedBound = '1';
    container.addEventListener('click', (e) => {
      const acceptBtn = e.target.closest('[data-invite-accept]');
      if (acceptBtn) {
        acceptGroupInvite(acceptBtn.dataset.inviteAccept || '', acceptBtn.dataset.inviteName || '');
        return;
      }
      const dismissBtn = e.target.closest('[data-invite-dismiss]');
      if (dismissBtn) {
        dismissGroupInvite(dismissBtn.dataset.inviteDismiss || '');
      }
    });
  }
}

window.acceptGroupInvite = async function(groupId, groupName) {
  const myName = (state.info && state.info.deviceName) || 'Me';
  await fetchApi('/api/groups/join', {
    method: 'POST',
    body: JSON.stringify({ groupId, groupName: groupName || '', yourName: myName }),
  });
  await fetchApi('/api/invites/dismiss', {
    method: 'POST',
    body: JSON.stringify({ groupId }),
  });
  showToast(`Joined group "${groupName}"!`);
  await refreshData();
  openGroupDetail(groupId);
};

window.dismissGroupInvite = async function(groupId) {
  await fetchApi('/api/invites/dismiss', {
    method: 'POST',
    body: JSON.stringify({ groupId }),
  });
  loadPendingInvites();
};

// Group Actions Sheet Button Handlers
safeOn(document.getElementById('btn-sheet-info'), 'click', () => {
  closeModal('modal-group-actions');
  if (currentActionGroupId) openGroupInfo(currentActionGroupId);
});

safeOn(document.getElementById('btn-sheet-chat'), 'click', () => {
  closeModal('modal-group-actions');
  if (currentActionGroupId) {
    switchView('view-chat');
    initChatView(currentActionGroupId);
  }
});

safeOn(document.getElementById('btn-sheet-qr'), 'click', () => {
  closeModal('modal-group-actions');
  if (currentActionGroupId) {
    const group = state.groups.find((g) => g.id === currentActionGroupId);
    if (group) {
      renderGroupQrCode(group);
      openModal('modal-group-qr');
    }
  }
});

safeOn(document.getElementById('btn-sheet-archive'), 'click', async () => {
  closeModal('modal-group-actions');
  if (!currentActionGroupId) return;
  const group = state.groups.find((g) => g.id === currentActionGroupId);
  if (!group) return;
  const nextArchived = !group.archived;
  triggerHaptic();
  await fetchApi(`/api/groups/${currentActionGroupId}/archive`, {
    method: 'POST',
    body: JSON.stringify({ archived: nextArchived }),
  });
  showToast(nextArchived ? `📦 "${group.name}" archived` : `📂 "${group.name}" unarchived`);
  await refreshData();
});

safeOn(document.getElementById('btn-sheet-leave'), 'click', () => {
  const gid = currentActionGroupId;
  closeModal('modal-group-actions');
  if (gid) leaveGroupById(gid);
});

safeOn(document.getElementById('btn-sheet-delete'), 'click', async () => {
  closeModal('modal-group-actions');
  if (!currentActionGroupId) return;
  const group = state.groups.find((g) => g.id === currentActionGroupId);
  const gName = group ? group.name : 'this group';

  const confirmed = confirm(
    `Delete group "${gName}"?\n\nThis will permanently remove all expenses, member balances, and chat history for this group on your device.`
  );
  if (!confirmed) return;

  await fetchApi(`/api/groups/${currentActionGroupId}`, { method: 'DELETE' });
  showToast(`Group "${gName}" deleted`);
  await refreshData();
});

safeOn(document.getElementById('btn-info-modal-copy-id'), 'click', () => {
  const badge = document.getElementById('info-modal-id-badge');
  const gid = badge ? badge.getAttribute('data-gid') : currentActionGroupId;
  if (gid) {
    navigator.clipboard.writeText(gid);
    showToast('Group ID copied to clipboard');
  }
});

// Bottom Navigation items
document.querySelectorAll('.bottom-nav .nav-item').forEach((item) => {
  item.addEventListener('click', () => {
    const viewId = item.getAttribute('data-view');
    if (viewId) switchView(viewId);
  });
});

// Header navigation & Modal Openers (Safe bindings)
safeOn(el.btnEditProfileNetwork, 'click', () => openModal('modal-profile'));
safeOn(el.btnEditProfileMenu, 'click', () => openModal('modal-profile'));
safeOn(el.btnSyncNowMenu, 'click', () => triggerManualSync());
safeOn(el.brandHome, 'click', () => switchView('view-groups'));
safeOn(el.statusPill, 'click', () => {
  switchView('view-menu');
  triggerManualSync();
});
safeOn(el.btnCertHeader, 'click', () => switchView('view-cert'));
safeOn(el.btnBackToGroups, 'click', () => switchView('view-groups'));
safeOn(el.btnCreateGroupModal, 'click', () => openModal('modal-create-group'));
safeOn(el.btnCreateFirstGroup, 'click', () => openModal('modal-create-group'));
safeOn(el.btnJoinGroupModal, 'click', () => openModal('modal-join-group'));
safeOn(el.btnManualPeerModal, 'click', () => openModal('modal-manual-peer'));
safeOn(el.btnImportCsvHome, 'click', () => openModal('modal-import-csv'));

// -------------------------------------------------------------
// 14. Activity Feed Logic
// -------------------------------------------------------------
let cachedActivities = [];

async function loadActivityFeed() {
  if (!el.activityListContainer) return;
  if (!el.activityListContainer.dataset.renderSig) {
    el.activityListContainer.innerHTML = Array.from({ length: 4 }, () => '<div class="skeleton-card"></div>').join('');
  }

  renderActivityGroupChips();

  const gid = state.activeActivityGroupFilter === 'ALL' ? '' : state.activeActivityGroupFilter;
  const endpoint = gid ? `/api/activity?groupId=${encodeURIComponent(gid)}` : '/api/activity';
  const data = await fetchApi(endpoint);

  if (Array.isArray(data)) {
    cachedActivities = data;
    renderActivityFeed(data);
  } else {
    el.activityListContainer.dataset.renderSig = 'empty';
    el.activityListContainer.innerHTML = '<div style="text-align: center; padding: 30px; color: var(--text-muted);">No activity recorded yet.</div>';
  }
}

function renderActivityGroupChips() {
  if (!el.activityGroupFilterChips) return;
  let html = `<div class="filter-chip ${state.activeActivityGroupFilter === 'ALL' ? 'active' : ''}" data-activity-group-id="ALL">All Groups</div>`;

  for (const g of state.groups) {
    const isActive = state.activeActivityGroupFilter === g.id;
    html += `<div class="filter-chip ${isActive ? 'active' : ''}" data-activity-group-id="${escapeHtml(g.id)}">${escapeHtml(g.name)}</div>`;
  }
  el.activityGroupFilterChips.innerHTML = html;
  if (!el.activityGroupFilterChips.dataset.delegatedBound) {
    el.activityGroupFilterChips.dataset.delegatedBound = '1';
    el.activityGroupFilterChips.addEventListener('click', (e) => {
      const chip = e.target.closest('.filter-chip[data-activity-group-id]');
      if (chip) {
        filterActivityByGroup(chip.dataset.activityGroupId || 'ALL');
      }
    });
  }
}

function filterActivityByGroup(gid) {
  state.activeActivityGroupFilter = gid;
  renderActivityGroupChips();
  loadActivityFeed();
}

function formatRelativeTime(dateStr, nowMs = Date.now(), parsedDate = null) {
  if (!dateStr) return '';
  const d = parsedDate || new Date(dateStr);
  const past = d.getTime();
  if (isNaN(past)) return dateStr;
  const diffSec = Math.floor((nowMs - past) / 1000);

  if (diffSec < 60) return 'Just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  if (diffSec < 172800) return 'Yesterday';
  if (diffSec < 604800) return `${Math.floor(diffSec / 86400)}d ago`;

  return IN_DATE_FMT.format(d);
}

function renderActivityFeed(activities) {
  if (!el.activityListContainer) return;

  const filteredActivities = (activities || []).filter((a) => a && a.type !== 'CHAT_MESSAGE');
  const actSig = `${state.activeActivityGroupFilter}|${filteredActivities.map((a) => `${a.timestamp}|${a.title}|${a.amount || ''}`).join(';')}`;
  if (el.activityListContainer.dataset.renderSig === actSig) {
    return;
  }
  el.activityListContainer.dataset.renderSig = actSig;

  if (filteredActivities.length === 0) {
    el.activityListContainer.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-icon">📜</div>
        <h3>No activity yet</h3>
        <p>When expenses, payments, or group members are added or synced, they will appear here in chronological order.</p>
      </div>
    `;
    return;
  }

  const nowMs = Date.now();
  const today = new Date(nowMs);
  const todayStr = today.toDateString();
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  const yesterdayStr = yesterday.toDateString();

  const parts = [];
  let lastDateHeader = '';

  for (const act of filteredActivities) {
    const d = act.timestamp ? new Date(act.timestamp) : today;
    let dateHeader = 'Earlier';
    if (!isNaN(d.getTime())) {
      const ds = d.toDateString();
      if (ds === todayStr) {
        dateHeader = 'Today';
      } else if (ds === yesterdayStr) {
        dateHeader = 'Yesterday';
      } else {
        dateHeader = IN_MONTH_YEAR_FMT.format(d);
      }
    }

    if (dateHeader !== lastDateHeader) {
      parts.push(`<div class="activity-date-header">${dateHeader}</div>`);
      lastDateHeader = dateHeader;
    }

    const relTime = formatRelativeTime(act.timestamp, nowMs, d);
    const amountHtml = act.amount
      ? `<div class="activity-amount">${escapeHtml(act.amount)}</div>`
      : '';

    parts.push(`
      <div class="activity-item" data-group-id="${escapeHtml(act.groupId || '')}">
        <div class="activity-icon-col">${escapeHtml(act.icon || '🧾')}</div>
        <div class="activity-content">
          <div class="activity-title">${escapeHtml(act.title)}</div>
          <div class="activity-subtitle">${escapeHtml(act.subtitle)}</div>
          <div class="activity-meta">
            <span>${escapeHtml(act.groupName)}</span>
            <span>•</span>
            <span>${relTime}</span>
          </div>
        </div>
        ${amountHtml}
      </div>
    `);
  }

  el.activityListContainer.innerHTML = parts.join('');
  if (!el.activityListContainer.dataset.delegatedBound) {
    el.activityListContainer.dataset.delegatedBound = '1';
    el.activityListContainer.addEventListener('click', (e) => {
      const item = e.target.closest('.activity-item[data-group-id]');
      if (item && item.dataset.groupId) {
        openGroupDetail(item.dataset.groupId);
      }
    });
  }
}

// -------------------------------------------------------------
// 15. GitHub In-App Auto-Update System
// -------------------------------------------------------------
const GITHUB_REPO = 'FLAMEPOSEIDON/splitwise-p2p';
let latestUpdateData = null;

async function checkForUpdates(isManual = false) {
  if (isManual && el.updateStatusText) {
    el.updateStatusText.textContent = 'Checking GitHub repository for updates...';
  }

  try {
    const headers = { Accept: 'application/vnd.github.v3+json' };
    const pat = (isNativeApp && window.AndroidBridge && typeof window.AndroidBridge.getGitHubToken === 'function')
      ? window.AndroidBridge.getGitHubToken()
      : localStorage.getItem('splitwise_github_pat');
    if (pat && pat.trim()) {
      headers['Authorization'] = `Bearer ${pat.trim()}`;
    }

    const res = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/commits/main`, { headers });

    if (!res.ok) throw new Error(`GitHub API HTTP ${res.status}`);
    const commitData = await res.json();

    const latestSha = commitData.sha.substring(0, 7);
    const commitMsg = commitData.commit.message.split('\n')[0];
    const commitDate = new Date(commitData.commit.author.date).toLocaleString('en-IN');
    const commitAuthor = commitData.commit.author.name;

    let currentSha = '';
    if (isNativeApp && window.AndroidBridge && typeof window.AndroidBridge.getInstalledCommit === 'function') {
      currentSha = window.AndroidBridge.getInstalledCommit();
    }
    if (!currentSha) {
      currentSha = localStorage.getItem('splitwise_installed_commit') || '';
    }
    const dismissedSha = localStorage.getItem('splitwise_dismissed_commit') || '';

    latestUpdateData = {
      sha: latestSha,
      fullSha: commitData.sha,
      message: commitMsg,
      date: commitDate,
      author: commitAuthor,
      downloadUrl: `https://github.com/FLAMEPOSEIDON/splitwise-p2p/releases/latest/download/SplitwiseP2P.apk`,
      repoUrl: `https://github.com/${GITHUB_REPO}`,
    };

    if (currentSha && latestSha !== currentSha && dismissedSha !== latestSha) {
      if (el.btnHeaderUpdate) el.btnHeaderUpdate.style.display = 'inline-flex';
      if (el.updateStatusText) {
        el.updateStatusText.innerHTML = `🚀 <strong style="color: var(--cyan);">Update Available:</strong> ${escapeHtml(commitMsg)} (${latestSha})`;
      }

      if (isManual) {
        openUpdateModal();
      }
    } else if (!currentSha) {
      // First run on this build: record this sha as current
      localStorage.setItem('splitwise_installed_commit', latestSha);
      if (isNativeApp && window.AndroidBridge && typeof window.AndroidBridge.setInstalledCommit === 'function') {
        window.AndroidBridge.setInstalledCommit(latestSha);
      }
      if (el.btnHeaderUpdate) el.btnHeaderUpdate.style.display = 'none';
      if (el.updateStatusText) {
        el.updateStatusText.innerHTML = `✅ Up to date (${latestSha})`;
      }
      if (isManual) {
        showToast('App is up to date!');
      }
    } else {
      if (el.btnHeaderUpdate) el.btnHeaderUpdate.style.display = 'none';
      if (el.updateStatusText) {
        el.updateStatusText.innerHTML = `✅ You are on the latest version (${latestSha}). Up to date!`;
      }
      if (isManual) {
        showToast('You are on the latest version!');
      }
    }
  } catch (err) {
    console.warn('Update check failed:', err);
    if (isManual) {
      if (el.updateStatusText) {
        el.updateStatusText.textContent = 'Could not reach GitHub. Check your internet connection or repository visibility.';
      }
      showToast('Could not reach GitHub.');
    }
  }
}

function dismissUpdate() {
  if (latestUpdateData) {
    localStorage.setItem('splitwise_dismissed_commit', latestUpdateData.sha);
    localStorage.setItem('splitwise_installed_commit', latestUpdateData.sha);
    if (isNativeApp && window.AndroidBridge && typeof window.AndroidBridge.setInstalledCommit === 'function') {
      window.AndroidBridge.setInstalledCommit(latestUpdateData.sha);
    }
  }
  if (el.btnHeaderUpdate) el.btnHeaderUpdate.style.display = 'none';
  if (el.updateStatusText) {
    el.updateStatusText.innerHTML = `✅ Up to date (marked as installed)`;
  }
  closeModal('modal-update-available');
  showToast('Update badge dismissed');
}
window.dismissUpdate = dismissUpdate;

function openUpdateModal() {
  if (!latestUpdateData) {
    checkForUpdates(true);
    return;
  }

  if (el.updateCommitMessage) el.updateCommitMessage.textContent = `"${latestUpdateData.message}"`;
  if (el.updateCommitMeta) {
    el.updateCommitMeta.textContent = `Commit: ${latestUpdateData.sha} by ${latestUpdateData.author} on ${latestUpdateData.date}`;
  }

  openModal('modal-update-available');
}

function performAppUpdate() {
  if (!latestUpdateData) return;

  const targetSha = latestUpdateData.sha;
  closeModal('modal-update-available');

  localStorage.setItem('splitwise_installed_commit', targetSha);
  localStorage.setItem('splitwise_dismissed_commit', targetSha);
  if (isNativeApp && window.AndroidBridge && typeof window.AndroidBridge.setInstalledCommit === 'function') {
    window.AndroidBridge.setInstalledCommit(targetSha);
  }

  if (isNativeApp && window.AndroidBridge && typeof window.AndroidBridge.installApkUpdate === 'function') {
    window.AndroidBridge.installApkUpdate(latestUpdateData.downloadUrl);
    showToast('Downloading latest APK update...');
  } else {
    window.open(latestUpdateData.downloadUrl, '_blank');
    showToast('Opening APK download...');
  }
}

// -------------------------------------------------------------
// 16. Online Cloud Sync (Supabase + Live Realtime)
// -------------------------------------------------------------

let realtimePullTimer = null;
function scheduleRealtimePull() {
  if (realtimePullTimer) clearTimeout(realtimePullTimer);
  realtimePullTimer = setTimeout(async () => {
    const res = await fetchApi('/api/addon/supabase/sync', { method: 'POST' });
    if (res && res.synced > 0) {
      await refreshData();
      if (state.activeGroupId) loadGroupDetail(state.activeGroupId, false);
      if (state.activeChatConversationId) loadMessages(state.activeChatConversationId);
      if (state.activeView === 'view-activity') loadActivityFeed();
    } else {
      await loadInfo();
    }
    if (el.mongoLastSyncTime && res && res.lastSyncTime) {
      el.mongoLastSyncTime.textContent = formatRelativeTime(res.lastSyncTime);
    }
  }, 450);
}

let realtimePresenceTimer = null;
function schedulePresencePull() {
  if (realtimePresenceTimer) clearTimeout(realtimePresenceTimer);
  realtimePresenceTimer = setTimeout(async () => {
    const prevCount = ((state.info && state.info.peers) || []).length;
    await fetchApi('/api/addon/supabase/sync', { method: 'POST' });
    await loadInfo();
    const newCount = ((state.info && state.info.peers) || []).length;
    if (state.activeView === 'view-chat' && newCount !== prevCount) {
      renderChatConversationChips(state.activeChatConversationId, false);
    }
  }, 400);
}

function stopSupabaseRealtime() {
  if (state.supabaseRealtimeHeartbeat) {
    clearInterval(state.supabaseRealtimeHeartbeat);
    state.supabaseRealtimeHeartbeat = null;
  }
  if (state.supabaseRealtimeWs) {
    try { state.supabaseRealtimeWs.close(); } catch (_) {}
    state.supabaseRealtimeWs = null;
  }
  state.supabaseRealtimeKey = null;
  if (el.cloudRealtimeBadge) el.cloudRealtimeBadge.style.display = 'none';
}

function initSupabaseRealtime(status) {
  if (!status || !status.enabled || !status.url || !status.anonKey) {
    stopSupabaseRealtime();
    return;
  }

  const keySig = `${status.url}|${status.anonKey}`;
  if (state.supabaseRealtimeKey === keySig && state.supabaseRealtimeWs &&
      (state.supabaseRealtimeWs.readyState === WebSocket.OPEN || state.supabaseRealtimeWs.readyState === WebSocket.CONNECTING)) {
    return;
  }

  stopSupabaseRealtime();
  state.supabaseRealtimeKey = keySig;

  try {
    const wsBase = status.url.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');
    const wsUrl = `${wsBase}/realtime/v1/websocket?apikey=${encodeURIComponent(status.anonKey)}&vsn=1.0.0`;
    const ws = new WebSocket(wsUrl);
    state.supabaseRealtimeWs = ws;

    ws.onopen = () => {
      if (state.supabaseRealtimeWs !== ws) return;
      ws.send(JSON.stringify({
        topic: 'realtime:splitwise_sync',
        event: 'phx_join',
        payload: {
          config: {
            broadcast: { self: false },
            presence: { key: '' },
            postgres_changes: [
              { event: '*', schema: 'public', table: 'expenses' },
              { event: '*', schema: 'public', table: 'messages' },
              { event: '*', schema: 'public', table: 'groups' },
              { event: '*', schema: 'public', table: 'members' },
              { event: '*', schema: 'public', table: 'cloud_presence' },
            ],
          },
        },
        ref: '1',
      }));
      if (el.cloudRealtimeBadge) el.cloudRealtimeBadge.style.display = 'inline-block';
      state.supabaseRealtimeHeartbeat = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ topic: 'phoenix', event: 'heartbeat', payload: {}, ref: 'hb' }));
        }
      }, 25000);
    };

    ws.onmessage = (evt) => {
      try {
        const msg = JSON.parse(evt.data);
        if (msg.event === 'postgres_changes' && msg.payload && msg.payload.data) {
          const data = msg.payload.data;
          if (data.table === 'cloud_presence') {
            schedulePresencePull();
            return;
          }
          const rec = data.record || data.old_record || {};
          const gid = (data.table === 'groups') ? rec.id : rec.group_id;
          const myDevId = state.info && state.info.deviceId;
          const isRelevantGroup = gid && (
            (state.groups || []).some((g) => g.id === gid) ||
            (myDevId && gid.startsWith('dm_') && gid.includes(myDevId))
          );
          const isInvitedMember = Boolean(
            data.table === 'members' && myDevId && rec.device_id === myDevId
          );
          if (isRelevantGroup || isInvitedMember) {
            scheduleRealtimePull();
          }
        }
      } catch (_) {}
    };

    ws.onclose = () => {
      if (el.cloudRealtimeBadge) el.cloudRealtimeBadge.style.display = 'none';
      if (state.supabaseRealtimeHeartbeat) {
        clearInterval(state.supabaseRealtimeHeartbeat);
        state.supabaseRealtimeHeartbeat = null;
      }
      if (state.supabaseRealtimeWs === ws) {
        state.supabaseRealtimeWs = null;
        state.supabaseRealtimeKey = null;
        if (state.cloudConfig && state.cloudConfig.enabled) {
          setTimeout(() => {
            if (state.cloudConfig && state.cloudConfig.enabled) {
              initSupabaseRealtime(state.cloudConfig);
            }
          }, 6000);
        }
      }
    };

    ws.onerror = () => {
      try { ws.close(); } catch (_) {}
    };
  } catch (_) {}
}

let isEditingCloudConfig = false;

async function disableCloudSyncWithFeedback() {
  isEditingCloudConfig = false;
  await fetchApi('/api/addon/supabase', { method: 'DELETE' });
  if (el.supabaseUrl) el.supabaseUrl.value = '';
  if (el.supabaseAnonKey) el.supabaseAnonKey.value = '';
  showToast('Cloud sync disabled. Switched to 100% Local.');
  await loadMongoStatus();
  await loadInfo();
}

async function loadMongoStatus() {
  const status = await fetchApi('/api/addon/supabase');
  state.cloudConfig = status || null;
  const isEnabled = status && (status.enabled === true || status.mode === 'dual');

  if (isEnabled) {
    if (el.modeBtnMongo) {
      el.modeBtnMongo.style.borderColor = 'var(--primary)';
      el.modeBtnMongo.style.background = 'rgba(16, 185, 129, 0.15)';
      el.modeBtnMongo.style.color = 'var(--primary)';
      el.modeBtnMongo.classList.add('active');
    }
    if (el.modeBtnLocal) {
      el.modeBtnLocal.style.borderColor = 'var(--border)';
      el.modeBtnLocal.style.background = 'transparent';
      el.modeBtnLocal.style.color = 'var(--text-muted)';
      el.modeBtnLocal.classList.remove('active');
    }

    if (!isEditingCloudConfig) {
      if (el.supabaseUrl) {
        el.supabaseUrl.value = '';
        el.supabaseUrl.placeholder = 'Saved & hidden — paste new link or URL to replace';
      }
      if (el.supabaseAnonKey) {
        el.supabaseAnonKey.value = '';
        el.supabaseAnonKey.placeholder = 'Saved & hidden — paste new key to replace';
      }
    }

    if (isEditingCloudConfig) {
      if (el.cloudConnectedSummary) el.cloudConnectedSummary.style.display = 'none';
      if (el.formMongoAddon) el.formMongoAddon.style.display = 'block';
      if (el.btnCancelEditCloud) el.btnCancelEditCloud.style.display = 'inline-flex';
    } else {
      if (el.formMongoAddon) el.formMongoAddon.style.display = 'none';
      if (el.btnCancelEditCloud) el.btnCancelEditCloud.style.display = 'none';
      if (el.cloudConnectedSummary) {
        el.cloudConnectedSummary.style.display = 'block';
        el.cloudConnectedSummary.classList.toggle('error', Boolean(status.lastError));
      }
      if (el.cloudConnectedHeading) {
        if (status.lastError) {
          el.cloudConnectedHeading.style.color = 'var(--rose)';
          el.cloudConnectedHeading.textContent = '⚠️ Cloud Connection Issue';
        } else if (status.connected === true) {
          el.cloudConnectedHeading.style.color = 'var(--primary)';
          el.cloudConnectedHeading.textContent = '🟢 Cloud Connected & Live';
        } else {
          el.cloudConnectedHeading.style.color = 'var(--cyan)';
          el.cloudConnectedHeading.textContent = '⏳ Connecting to Supabase Cloud...';
        }
      }
      if (el.cloudConnectedProject) {
        const keyTag = status.keyFingerprint
          ? ` • Key ID: ${status.keyFingerprint}`
          : (status.anonKey && status.anonKey.length > 6 ? ` • Key ••••${status.anonKey.slice(-6)}` : '');
        if (status.lastError) {
          el.cloudConnectedProject.textContent = status.lastError;
        } else if (status.configuredViaQr) {
          el.cloudConnectedProject.textContent = `🔒 Connected (Hidden)${keyTag}`;
        } else {
          const cleanHost = (status.url || '').replace(/^https?:\/\//i, '').replace(/\/+$/, '');
          el.cloudConnectedProject.textContent = `${cleanHost}${keyTag}`;
        }
      }
      const mismatchEl = document.getElementById('cloud-key-mismatch-alert');
      if (mismatchEl) {
        const unreadable = Number(status.unreadableCount) || 0;
        if (unreadable > 0) {
          const fpTxt = status.keyFingerprint ? ` (this phone Key ID: ${escapeHtml(status.keyFingerprint)})` : '';
          mismatchEl.innerHTML = `⚠️ <strong>${unreadable} encrypted item${unreadable === 1 ? '' : 's'} couldn't decrypt${fpTxt}.</strong><br>Both phones must use the exact same Supabase key (both <code>eyJ...</code> or both <code>sb_publishable_</code>). Tap <strong>✏️ Edit → Scan Friend's Cloud QR</strong> to match keys.`;
          mismatchEl.style.display = 'block';
        } else {
          mismatchEl.style.display = 'none';
          mismatchEl.innerHTML = '';
        }
      }
      const bgRow = document.getElementById('cloud-bg-sync-row');
      const bgBtn = document.getElementById('btn-toggle-bg-sync');
      if (bgRow) bgRow.style.display = isNativeApp ? 'flex' : 'none';
      if (bgBtn) {
        const bgOn = status.backgroundSyncEnabled === true;
        bgBtn.textContent = bgOn ? '🟢 On' : 'Off';
        bgBtn.style.color = bgOn ? 'var(--primary)' : 'var(--text-muted)';
        bgBtn.style.borderColor = bgOn ? 'rgba(16, 185, 129, 0.45)' : 'var(--border)';
      }
    }

    if (el.mongoSyncInfo) el.mongoSyncInfo.style.display = 'block';
    if (el.mongoStatusBadge) {
      if (status.lastError) {
        el.mongoStatusBadge.innerHTML = `<span style="color: var(--rose); font-weight: 600;">⚠️ ${escapeHtml(status.lastError)}</span>`;
      } else if (status.connected === true) {
        el.mongoStatusBadge.innerHTML = '<span style="color: var(--primary); font-weight: 600;">● Connected to Supabase (Cloud Synced)</span>';
      } else {
        el.mongoStatusBadge.innerHTML = '<span style="color: var(--cyan); font-weight: 600;">● Enabled (Connecting/Syncing...)</span>';
      }
    }
    if (el.mongoLastSyncTime) {
      el.mongoLastSyncTime.textContent = status.lastSyncTime ? formatRelativeTime(status.lastSyncTime) : 'Never';
    }
    initSupabaseRealtime(status);
  } else {
    isEditingCloudConfig = false;
    if (el.modeBtnLocal) {
      el.modeBtnLocal.style.borderColor = 'var(--primary)';
      el.modeBtnLocal.style.background = 'rgba(16, 185, 129, 0.15)';
      el.modeBtnLocal.style.color = 'var(--primary)';
      el.modeBtnLocal.classList.add('active');
    }
    if (el.modeBtnMongo) {
      el.modeBtnMongo.style.borderColor = 'var(--border)';
      el.modeBtnMongo.style.background = 'transparent';
      el.modeBtnMongo.style.color = 'var(--text-muted)';
      el.modeBtnMongo.classList.remove('active');
    }
    if (el.supabaseUrl) {
      el.supabaseUrl.placeholder = 'https://xxxxx.supabase.co or splitwise://c?...';
    }
    if (el.supabaseAnonKey) {
      el.supabaseAnonKey.placeholder = 'Paste anon / sb_publishable key';
    }
    if (el.cloudConnectedSummary) el.cloudConnectedSummary.style.display = 'none';
    if (el.formMongoAddon) el.formMongoAddon.style.display = 'none';
    if (el.btnCancelEditCloud) el.btnCancelEditCloud.style.display = 'none';
    if (el.mongoSyncInfo) el.mongoSyncInfo.style.display = 'none';
    if (el.mongoStatusBadge) {
      el.mongoStatusBadge.textContent = 'Status: 100% Local Only (Offline Mesh)';
    }
    stopSupabaseRealtime();
  }
  updateHeaderStatusPill();
}

if (el.supabaseUrl) {
  const handleSupabaseUrlPaste = () => {
    const val = el.supabaseUrl.value.trim();
    if (val.startsWith('splitwise://')) {
      const parsed = parseInviteInput(val);
      if (parsed.sbUrl || parsed.sbKey) {
        if (parsed.sbUrl) el.supabaseUrl.value = parsed.sbUrl;
        if (parsed.sbKey && el.supabaseAnonKey) el.supabaseAnonKey.value = parsed.sbKey;
        showToast('Cloud config pasted! Tap Save & Connect.');
      }
    }
  };
  el.supabaseUrl.addEventListener('change', handleSupabaseUrlPaste);
  el.supabaseUrl.addEventListener('input', handleSupabaseUrlPaste);
}

safeOn(el.modeBtnLocal, 'click', disableCloudSyncWithFeedback);

safeOn(el.modeBtnMongo, 'click', () => {
  if (el.modeBtnMongo) {
    el.modeBtnMongo.style.borderColor = 'var(--primary)';
    el.modeBtnMongo.style.background = 'rgba(16, 185, 129, 0.15)';
    el.modeBtnMongo.style.color = 'var(--primary)';
  }
  if (el.modeBtnLocal) {
    el.modeBtnLocal.style.borderColor = 'var(--border)';
    el.modeBtnLocal.style.background = 'transparent';
    el.modeBtnLocal.style.color = 'var(--text-muted)';
  }
  const alreadyEnabled = Boolean(state.cloudConfig && (state.cloudConfig.enabled === true || state.cloudConfig.mode === 'dual'));
  if (alreadyEnabled && !isEditingCloudConfig) {
    if (el.cloudConnectedSummary) el.cloudConnectedSummary.style.display = 'block';
    if (el.formMongoAddon) el.formMongoAddon.style.display = 'none';
  } else {
    if (el.cloudConnectedSummary) el.cloudConnectedSummary.style.display = 'none';
    if (el.formMongoAddon) el.formMongoAddon.style.display = 'block';
    if (el.btnCancelEditCloud) el.btnCancelEditCloud.style.display = alreadyEnabled ? 'inline-flex' : 'none';
    if (el.supabaseUrl && !el.supabaseUrl.value) el.supabaseUrl.focus();
  }
});

safeOn(el.btnEditCloud, 'click', () => {
  isEditingCloudConfig = true;
  if (el.supabaseUrl) {
    el.supabaseUrl.value = '';
    el.supabaseUrl.placeholder = 'Saved & hidden — paste new link or URL to replace';
  }
  if (el.supabaseAnonKey) {
    el.supabaseAnonKey.value = '';
    el.supabaseAnonKey.placeholder = 'Saved & hidden — paste new key to replace';
  }
  if (el.cloudConnectedSummary) el.cloudConnectedSummary.style.display = 'none';
  if (el.formMongoAddon) el.formMongoAddon.style.display = 'block';
  if (el.btnCancelEditCloud) el.btnCancelEditCloud.style.display = 'inline-flex';
  if (el.supabaseUrl) el.supabaseUrl.focus();
});

safeOn(el.btnCancelEditCloud, 'click', () => {
  isEditingCloudConfig = false;
  loadMongoStatus();
});

safeOn(el.btnDisableCloudSummary, 'click', disableCloudSyncWithFeedback);

safeOn(document.getElementById('btn-toggle-bg-sync'), 'click', async () => {
  const cur = Boolean(state.cloudConfig && state.cloudConfig.backgroundSyncEnabled === true);
  const next = !cur;
  triggerHaptic();
  const res = await fetchApi('/api/addon/supabase/background', {
    method: 'POST',
    body: JSON.stringify({ enabled: next }),
  });
  if (res && res.success !== false) {
    showToast(next ? '🟢 Always-Online live sync enabled' : '🔕 Silent background sync active (~15m, no banner)');
    await loadMongoStatus();
  }
});

safeOn(el.formMongoAddon, 'submit', async (e) => {
  e.preventDefault();
  let url = el.supabaseUrl ? el.supabaseUrl.value.trim() : '';
  let anonKey = el.supabaseAnonKey ? el.supabaseAnonKey.value.trim() : '';

  if (url.startsWith('splitwise://')) {
    const parsed = parseInviteInput(url);
    if (parsed.sbUrl) url = parsed.sbUrl;
    if (parsed.sbKey && !anonKey) anonKey = parsed.sbKey;
    if (el.supabaseUrl) el.supabaseUrl.value = url;
    if (el.supabaseAnonKey) el.supabaseAnonKey.value = anonKey;
  }

  if (!url || !anonKey) {
    alert('Please enter both your Supabase Project URL (https://...) and Anon Key.');
    return;
  }

  showToast('Testing Supabase connection...');
  const res = await fetchApi('/api/addon/supabase', {
    method: 'POST',
    body: JSON.stringify({ url, anonKey, enabled: true }),
  });

  if (res && (res.success || res.connected)) {
    isEditingCloudConfig = false;
    showToast('Supabase Cloud Connected & Syncing!');
    await loadMongoStatus();
    setTimeout(refreshData, 1200);
  } else {
    alert('Supabase connection failed:\n' + ((res && (res.error || res.message)) || 'Check URL, Anon Key, and ensure supabase_schema.sql was executed.'));
    await loadMongoStatus();
  }
});

safeOn(el.btnDisableMongo, 'click', disableCloudSyncWithFeedback);

safeOn(el.btnShowCloudQr, 'click', openCloudConfigQrModal);

safeOn(el.btnScanCloudQr, 'click', () => {
  if (isNativeApp && window.AndroidBridge && typeof window.AndroidBridge.scanQrCode === 'function') {
    window.AndroidBridge.scanQrCode();
  } else {
    showToast('Camera QR scanner requires the Android app. You can paste a splitwise:// config link directly in the URL box!');
  }
});

safeOn(el.btnCopyCloudConfig, 'click', () => {
  if (state.cloudConfig && state.cloudConfig.url && state.cloudConfig.anonKey) {
    const shareLink = buildCloudShareLink(state.cloudConfig.url, state.cloudConfig.anonKey);
    navigator.clipboard.writeText(shareLink);
    showToast('Config link copied! Send on WhatsApp/Telegram — friends can tap it directly or paste in Join Group / Cloud Sync.');
  } else {
    showToast('Connect Supabase first before sharing config');
  }
});

safeOn(el.btnModalCopyCloudLink, 'click', () => {
  if (state.cloudConfig && state.cloudConfig.url && state.cloudConfig.anonKey) {
    const shareLink = buildCloudShareLink(state.cloudConfig.url, state.cloudConfig.anonKey);
    navigator.clipboard.writeText(shareLink);
    showToast('Config link copied! Friends can tap it directly or paste in Join Group / Cloud Sync.');
  }
});

safeOn(el.btnSyncMongoNow, 'click', async () => {
  showToast('☁️ Syncing with Supabase Cloud...');
  const res = await fetchApi('/api/addon/supabase/sync', { method: 'POST' });
  if (res && res.success !== false) {
    const count = res.synced || 0;
    showToast(count > 0 ? `Synced ${count} cloud update(s)!` : 'Cloud is up to date!');
    await loadMongoStatus();
    await refreshData();
    if (state.activeGroupId) loadGroupDetail(state.activeGroupId, false);
    if (state.activeChatConversationId) loadMessages(state.activeChatConversationId);
  } else {
    showToast((res && res.error) || 'Cloud sync failed');
    await loadMongoStatus();
  }
});

function saveTextExportFile(filename, mimeType, content, label) {
  if (isNativeApp && window.AndroidBridge && typeof window.AndroidBridge.saveExportFile === 'function') {
    try {
      const raw = window.AndroidBridge.saveExportFile(filename, mimeType, content);
      const res = raw ? JSON.parse(raw) : { success: false, error: 'Empty response' };
      if (res && res.success) {
        triggerHaptic();
        showToast(`✅ ${label} saved to ${res.path || ('Downloads/' + filename)}`);
      } else {
        showToast(`❌ Export failed: ${(res && res.error) || 'Could not save file'}`);
      }
      return;
    } catch (e) {
      showToast(`❌ Export failed: ${e.message || 'Bridge error'}`);
      return;
    }
  }
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.setAttribute('href', url);
  link.setAttribute('download', filename);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
  triggerHaptic();
  showToast(`✅ ${label} downloaded (${filename})`);
}

safeOn(el.btnExportFullBackup, 'click', async () => {
  showToast('Preparing full JSON backup...');
  const data = await fetchApi('/api/backup');
  if (!data || typeof data !== 'object') {
    showToast('Backup export failed');
    return;
  }
  const dateTag = new Date().toISOString().split('T')[0];
  const filename = `settlemint_backup_${dateTag}.json`;
  saveTextExportFile(filename, 'application/json;charset=utf-8;', JSON.stringify(data, null, 2), 'Backup JSON');
});

if (el.backupFileInput) {
  el.backupFileInput.addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async (ev) => {
      try {
        const parsed = JSON.parse(ev.target.result);
        const res = await fetchApi('/api/backup', {
          method: 'POST',
          body: JSON.stringify(parsed),
        });
        if (res && res.success !== false) {
          triggerHaptic();
          showToast(`✅ Restored ${res.groups || 0} groups & ${res.expenses || 0} expenses!`);
          await refreshData();
        } else {
          alert('Restore failed: ' + ((res && res.error) || 'Invalid backup file'));
        }
      } catch (err) {
        alert('Invalid backup JSON file: ' + err.message);
      } finally {
        el.backupFileInput.value = '';
      }
    };
    reader.readAsText(file);
  });
}

window.loadMongoStatus = loadMongoStatus;
window.loadActivityFeed = loadActivityFeed;
window.filterActivityByGroup = filterActivityByGroup;
window.checkForUpdates = checkForUpdates;
window.openUpdateModal = openUpdateModal;
window.dismissUpdate = dismissUpdate;
window.triggerManualSync = triggerManualSync;
window.performAppUpdate = performAppUpdate;
window.openEditExpenseModal = openEditExpenseModal;
window.deleteExpense = deleteExpense;
window.promptSettleUp = promptSettleUp;
window.autoSplitRemaining = autoSplitRemaining;
window.resetEqualShares = resetEqualShares;

safeOn(el.btnPerformUpdate, 'click', performAppUpdate);
safeOn(el.btnHeaderUpdate, 'click', openUpdateModal);

safeOn(document.getElementById('btn-copy-apk-link'), 'click', async () => {
  const apkUrl = `https://github.com/${GITHUB_REPO}/releases/latest/download/SplitwiseP2P.apk`;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(apkUrl);
    }
    triggerHaptic();
    showToast('🔗 Latest APK link copied! Share it with friends.');
  } catch (_) {
    showToast(apkUrl);
  }
});

safeOn(document.getElementById('btn-install-pwa-menu'), 'click', async () => {
  if (!state.deferredInstallPrompt) {
    showToast('Use your browser menu → Add to Home screen');
    return;
  }
  state.deferredInstallPrompt.prompt();
  try {
    await state.deferredInstallPrompt.userChoice;
  } catch (_) {}
  state.deferredInstallPrompt = null;
  const pwaBtn = document.getElementById('btn-install-pwa-menu');
  if (pwaBtn) pwaBtn.style.display = 'none';
});

function setupViewportLock() {
  const vv = window.visualViewport;
  let baseHeight = vv ? vv.height : window.innerHeight;

  const updateViewportMetrics = () => {
    const h = vv ? vv.height : window.innerHeight;
    if (h > baseHeight) baseHeight = h;
    document.documentElement.style.setProperty('--app-vh', `${Math.round(h)}px`);

    const activeEl = document.activeElement;
    const isInputFocused = activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA');
    const isKeyboardOpen = Boolean(isInputFocused && baseHeight - h > 140);
    document.body.classList.toggle('keyboard-open', isKeyboardOpen);

    if (state.activeView === 'view-chat') {
      window.scrollTo(0, 0);
      if (isKeyboardOpen) {
        const msgBox = document.getElementById('main-chat-messages');
        if (msgBox) {
          requestAnimationFrame(() => {
            msgBox.scrollTop = msgBox.scrollHeight;
          });
        }
      }
    }
  };

  let _vpFocusTimer = null;
  const scheduleViewportUpdate = (delay) => {
    if (_vpFocusTimer) clearTimeout(_vpFocusTimer);
    _vpFocusTimer = setTimeout(() => {
      _vpFocusTimer = null;
      updateViewportMetrics();
    }, delay);
  };
  if (vv) {
    vv.addEventListener('resize', updateViewportMetrics);
  }
  window.addEventListener('resize', updateViewportMetrics);
  document.addEventListener('focusin', () => scheduleViewportUpdate(60));
  document.addEventListener('focusout', () => scheduleViewportUpdate(80));
  updateViewportMetrics();
}

function isInsideHorizontalScroller(target) {
  if (!target || typeof target.closest !== 'function') return false;
  const scroller = target.closest('.filter-scroll, .total-bars-scroll, .total-cal-year-pills, .menu-tabs-bar, .tabs');
  return Boolean(scroller && scroller.scrollWidth > scroller.clientWidth + 6);
}

function getSwipeContext() {
  if (state.activeView === 'view-group-detail') {
    const tabs = ['expenses', 'balances', 'members', 'total'];
    const curTab = state.activeDetailTab || 'expenses';
    const curIdx = tabs.indexOf(curTab);
    const dragEl = curTab === 'total'
      ? document.querySelector('#tab-content-total [data-total-swipe-body="1"]')
      : document.getElementById(`tab-content-${curTab}`);
    return {
      mode: 'detail',
      items: tabs,
      curIdx,
      dragEl,
      canPrev: curIdx > 0,
      canNext: curIdx >= 0 && curIdx < tabs.length - 1,
    };
  }
  const rootViews = ['view-groups', 'view-chat', 'view-activity', 'view-menu'];
  const curIdx = rootViews.indexOf(state.activeView);
  if (curIdx === -1) return null;
  return {
    mode: 'root',
    items: rootViews,
    curIdx,
    dragEl: document.getElementById(state.activeView),
    canPrev: curIdx > 0,
    canNext: curIdx < rootViews.length - 1,
  };
}

function setupSwipeTabNavigation() {
  let startX = null;
  let startY = null;
  let lastDx = 0;
  let lastDy = 0;
  let startTime = 0;
  let lockedAxis = null;
  let swipeCtx = null;
  let dragRafId = null;
  let pendingX = 0;
  let pendingOpacity = 1;

  const resetDragVisual = (elToReset, animate) => {
    if (!elToReset) return;
    if (animate) {
      elToReset.classList.add('swipe-snap-back');
      elToReset.style.transform = '';
      setTimeout(() => {
        elToReset.classList.remove('swipe-snap-back');
        elToReset.style.willChange = '';
      }, 220);
    } else {
      elToReset.classList.remove('swipe-snap-back');
      elToReset.style.transform = '';
      elToReset.style.willChange = '';
    }
  };

  document.addEventListener('touchstart', (e) => {
    if (!e.touches || e.touches.length !== 1 || document.body.classList.contains('modal-open')) {
      startX = null;
      return;
    }
    const target = e.target;
    if (target && (target.closest('input, textarea, select, [data-no-swipe], #home-balance-filter-menu') || isInsideHorizontalScroller(target))) {
      startX = null;
      return;
    }
    swipeCtx = getSwipeContext();
    if (!swipeCtx) {
      startX = null;
      return;
    }
    startX = e.touches[0].clientX;
    startY = e.touches[0].clientY;
    lastDx = 0;
    lastDy = 0;
    startTime = Date.now();
    lockedAxis = null;
    if (swipeCtx.dragEl) {
      swipeCtx.dragEl.classList.remove('swipe-snap-back');
    }
  }, { passive: true });

  document.addEventListener('touchmove', (e) => {
    if (startX === null || !e.touches || e.touches.length !== 1) return;
    const dx = e.touches[0].clientX - startX;
    const dy = e.touches[0].clientY - startY;
    lastDx = dx;
    lastDy = dy;

    if (!lockedAxis) {
      if (Math.abs(dy) > 12 && Math.abs(dy) >= Math.abs(dx)) {
        lockedAxis = 'y';
        startX = null;
        return;
      }
      if (Math.abs(dx) > 14 && Math.abs(dx) > Math.abs(dy) * 1.25) {
        lockedAxis = 'x';
        if (swipeCtx && swipeCtx.dragEl) swipeCtx.dragEl.style.willChange = 'transform';
      } else {
        return;
      }
    }

    if (lockedAxis === 'x' && swipeCtx && swipeCtx.dragEl) {
      const movingRight = dx > 0;
      const blockedEdge = (movingRight && !swipeCtx.canPrev) || (!movingRight && !swipeCtx.canNext);
      const factor = blockedEdge ? 0.2 : 0.55;
      pendingX = Math.max(-135, Math.min(135, dx * factor));
      if (!dragRafId) {
        dragRafId = requestAnimationFrame(() => {
          dragRafId = null;
          if (swipeCtx && swipeCtx.dragEl && lockedAxis === 'x') {
            swipeCtx.dragEl.style.transform = `translate3d(${pendingX.toFixed(1)}px, 0, 0)`;
          }
        });
      }
    }
  }, { passive: true });

  const finishSwipe = (e, cancelled) => {
    if (dragRafId) {
      cancelAnimationFrame(dragRafId);
      dragRafId = null;
    }
    if (startX === null) return;
    const touch = e.changedTouches && e.changedTouches[0];
    const dx = touch ? (touch.clientX - startX) : lastDx;
    const dy = touch ? (touch.clientY - startY) : lastDy;
    const elapsed = Date.now() - startTime;
    const ctx = swipeCtx;
    const wasHorizontal = lockedAxis === 'x';
    startX = null;
    swipeCtx = null;
    lockedAxis = null;

    if (cancelled || !ctx) {
      if (ctx && ctx.dragEl) resetDragVisual(ctx.dragEl, true);
      return;
    }

    const isFastFlick = elapsed < 280 && Math.abs(dx) >= 38;
    const isLongDrag = elapsed <= 750 && Math.abs(dx) >= 62;
    const chatGuardOk = !(ctx.mode === 'root' && state.activeView === 'view-chat' && Math.abs(dx) < 74);
    const validAngle = Math.abs(dx) > Math.abs(dy) * 1.3 && Math.abs(dy) <= 105;

    if ((isFastFlick || isLongDrag) && chatGuardOk && validAngle) {
      const dir = dx < 0 ? 1 : -1;
      const nextIdx = ctx.curIdx + dir;
      if (nextIdx >= 0 && nextIdx < ctx.items.length) {
        resetDragVisual(ctx.dragEl, false);
        triggerHaptic();
        if (ctx.mode === 'detail') {
          switchDetailTab(ctx.items[nextIdx], dir > 0 ? 'next' : 'prev');
        } else {
          switchView(ctx.items[nextIdx]);
        }
        return;
      }
    }

    if (wasHorizontal && ctx.dragEl) {
      resetDragVisual(ctx.dragEl, true);
    }
  };

  document.addEventListener('touchend', (e) => finishSwipe(e, false), { passive: true });
  document.addEventListener('touchcancel', (e) => finishSwipe(e, true), { passive: true });
}

// Initialize on Load
function initApp() {
  setupViewportLock();
  setupSwipeTabNavigation();
  attachChatScrollListeners();
  connectWebSocket();
  refreshData();
  loadMongoStatus();
  setTimeout(() => {
    const lastCheck = parseInt(localStorage.getItem('settlemint_last_update_check_ms') || '0', 10) || 0;
    if ((Date.now() - lastCheck) >= 3600000) {
      localStorage.setItem('settlemint_last_update_check_ms', String(Date.now()));
      checkForUpdates(false);
    }
  }, 5000);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initApp);
} else {
  initApp();
}
