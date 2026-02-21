/**
 * ServiceNow Tab Groups – background script
 * - Groups tabs by ServiceNow instance (*.service-now.com) with instance name as group title
 * - Pre-loaded group/tabs are created only after a session is established (g_user_date_format on the page)
 * - Maintains a shared "pre-loaded" group (at end, collapsed) with one tab per instance at /nav_to.do?uri=blank.do
 * - On "new tab in group" (blank tab in an instance group): swap with pre-loaded tab and refill pre-loaded in background
 */

const SERVICE_NOW_HOST = '.service-now.com';
const PRELOADED_GROUP_TITLE = 'pre-loaded';
const BLANK_DO_PATH = '/nav_to.do?uri=blank.do';
const PRELOAD_FALLBACK_MS = 5000;  // If no session message, create pre-loaded after this delay
const PRELOAD_DELAY_MS = 4000;     // Schedule pre-loaded creation this long after instance group is ensured

// Tabs we're currently navigating to blank.do (don't treat as "instance tab" to group)
const tabsNavigatingToPreloaded = new Set();
// Tab IDs we're swapping (ignore onCreated/onUpdated during swap)
let swapInProgress = false;
// Only one pre-loaded creation per (windowId, instanceName) at a time; prevents flood from multiple frames
const preloadCreationLock = {};
// Only one refill per (windowId, instanceName) at a time; prevents two tabs when last pre-loaded is closed
const preloadRefillLock = {};
// Only one instance-group operation per (windowId, instanceName) at a time; prevents duplicate groups from rapid onUpdated
const instanceGroupLock = {};
// Debounce session messages (many frames can send); ignore same instance within this ms
const SESSION_DEBOUNCE_MS = 3000;
const lastSessionByKey = {};

function getInstanceName(url) {
  if (!url || typeof url !== 'string') return null;
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    if (host.endsWith(SERVICE_NOW_HOST)) {
      const instance = host.slice(0, -SERVICE_NOW_HOST.length);
      return instance || null;
    }
  } catch (_) {}
  return null;
}

function isServiceNowUrl(url) {
  return getInstanceName(url) !== null;
}

function isBlankDoUrl(url) {
  if (!url || typeof url !== 'string') return false;
  try {
    const u = new URL(url);
    return u.pathname === '/nav_to.do' && u.searchParams.get('uri') === 'blank.do';
  } catch (_) {}
  return false;
}

function getBlankDoUrl(instanceName) {
  return `https://${instanceName}${SERVICE_NOW_HOST}${BLANK_DO_PATH}`;
}

/** URLs that count as "blank" when opened as new tab in group */
function isBlankNewTabUrl(url) {
  if (!url) return true;
  const u = (url || '').toLowerCase();
  return u === 'about:blank' || u === 'chrome://newtab/' || u === 'edge://newtab/' || u.startsWith('chrome://newtab') || u.startsWith('edge://newtab');
}

function getStorageKey(windowId) {
  return `window_${windowId}`;
}

function getStorage() {
  return new Promise(resolve => chrome.storage.local.get(null, data => resolve(data || {})));
}

function setStorageItem(key, value) {
  return new Promise(resolve => chrome.storage.local.set({ [key]: value }, resolve));
}

async function getWindowState(windowId) {
  const key = getStorageKey(windowId);
  const all = await getStorage();
  return all[key] || { preLoadedGroupId: null, instances: {} };
}

async function setWindowState(windowId, state) {
  await setStorageItem(getStorageKey(windowId), state);
}

function findInstanceByGroupId(state, groupId) {
  for (const [name, data] of Object.entries(state.instances || {})) {
    if (data.groupId === groupId) return name;
  }
  return null;
}

/** Promisify tabGroups.update for reliable title/state updates */
function tabGroupsUpdate(groupId, updateProps) {
  return new Promise((resolve, reject) => {
    chrome.tabGroups.update(groupId, updateProps, () => {
      if (chrome.runtime.lastError) reject(chrome.runtime.lastError);
      else resolve();
    });
  });
}

/** Promisify tabs.group so we always get groupId (callback form for MV2 compatibility) */
function tabsGroup(options) {
  return new Promise((resolve, reject) => {
    chrome.tabs.group(options, (groupId) => {
      if (chrome.runtime.lastError) reject(chrome.runtime.lastError);
      else resolve(groupId);
    });
  });
}

/** Return the tab group if it exists, or null if the group was removed */
function tabGroupGet(groupId) {
  return new Promise((resolve) => {
    chrome.tabGroups.get(groupId, (group) => {
      resolve(chrome.runtime.lastError ? null : group);
    });
  });
}

/** Set group title; retry several times with longer delays (Edge sometimes applies title late) */
function setGroupTitleWithRetries(groupId, title) {
  const delays = [0, 100, 400, 1000, 2000];
  delays.forEach((delay, i) => {
    setTimeout(() => {
      chrome.tabGroups.update(groupId, { title }, () => {
        if (chrome.runtime.lastError && i === delays.length - 1) return;
      });
    }, delay);
  });
}

/** Ensure a tab group exists for this instance and move the tab into it; set group title. Does NOT create pre-loaded (that happens after session). */
async function ensureInstanceGroupOnly(instanceName, tabId, windowId) {
  try {
    const tab = await new Promise((resolve) => chrome.tabs.get(tabId, (t) => resolve(t)));
    if (tab && tab.url && isBlankDoUrl(tab.url)) return;
  } catch (_) {}

  const lockKey = `${windowId}_${instanceName}`;
  if (instanceGroupLock[lockKey]) return;
  instanceGroupLock[lockKey] = true;

  try {
    const state = await getWindowState(windowId);
    const { instances } = state;
    let instanceData = instances[instanceName];

    // Tab already in the correct instance group – just refresh title and leave (avoids duplicate groups from rapid onUpdated)
    if (instanceData?.groupId != null) {
      try {
        const current = await new Promise((resolve) => chrome.tabs.get(tabId, (t) => resolve(t)));
        if (current && current.groupId === instanceData.groupId) {
          setGroupTitleWithRetries(instanceData.groupId, instanceName);
          return;
        }
      } catch (_) {}
    }

    // Try to add tab to existing group first; only create new group when that fails (e.g. group was removed)
    if (instanceData?.groupId != null) {
      try {
        await tabsGroup({ tabIds: [tabId], groupId: instanceData.groupId });
        if (!instanceData.firstSeenAt) instanceData.firstSeenAt = Date.now();
        await tabGroupsUpdate(instanceData.groupId, { title: instanceName });
        setGroupTitleWithRetries(instanceData.groupId, instanceName);
        await setWindowState(windowId, { ...state, instances });
        schedulePreLoadedCreation(instanceName, windowId);
        return;
      } catch (_) {
        instanceData = { ...instanceData, groupId: undefined };
        instances[instanceName] = instanceData;
      }
    }

    // No group or group was removed – create new one
    const groupId = await tabsGroup({ tabIds: [tabId] });
    if (typeof groupId !== 'number') return;
    instanceData = { groupId, preLoadedTabId: null, firstSeenAt: instanceData?.firstSeenAt ?? Date.now() };
    instances[instanceName] = instanceData;
    await setWindowState(windowId, { ...state, instances });
    setGroupTitleWithRetries(groupId, instanceName);
    schedulePreLoadedCreation(instanceName, windowId);
  } finally {
    delete instanceGroupLock[lockKey];
  }
}

/** Schedule pre-loaded tab/group creation after a short delay (does not rely on session message). */
function schedulePreLoadedCreation(instanceName, windowId) {
  setTimeout(() => {
    ensurePreLoadedForInstanceAfterSession(instanceName, windowId).catch(() => {});
  }, PRELOAD_DELAY_MS);
}

/** Called when session is established (g_user_date_format). Ensures pre-loaded group exists and one pre-loaded tab for this instance. */
async function ensurePreLoadedForInstanceAfterSession(instanceName, windowId) {
  const lockKey = windowId + '_' + instanceName;
  if (preloadCreationLock[lockKey]) return;
  preloadCreationLock[lockKey] = true;
  try {
    const state = await getWindowState(windowId);
    let { preLoadedGroupId, instances } = state;
    let instanceData = instances[instanceName];

    if (!instanceData || !instanceData.groupId) return;
    // Only create pre-loaded when the instance group still exists and has at least one tab (e.g. scheduled call after user closed everything)
    if (!(await tabGroupGet(instanceData.groupId))) return;
    const tabsInInstanceGroup = await new Promise(resolve => chrome.tabs.query({ groupId: instanceData.groupId }, resolve));
    if (tabsInInstanceGroup.length === 0) return;
    // Already have a pre-loaded tab for this instance – verify it still exists and skip if so
    if (instanceData.preLoadedTabId) {
      try {
        const existing = await new Promise((resolve) => chrome.tabs.get(instanceData.preLoadedTabId, (t) => resolve(t)));
        if (existing && existing.id) return;
      } catch (_) {}
    }

  if (!preLoadedGroupId) {
    const preloadedTab = await chrome.tabs.create({
      url: getBlankDoUrl(instanceName),
      windowId,
      active: false
    });
    tabsNavigatingToPreloaded.add(preloadedTab.id);
    const gid = await tabsGroup({ tabIds: [preloadedTab.id] });
    if (typeof gid !== 'number') { tabsNavigatingToPreloaded.delete(preloadedTab.id); return; }
    await tabGroupsUpdate(gid, { title: PRELOADED_GROUP_TITLE, collapsed: true });
    await chrome.tabGroups.move(gid, { index: -1 });
    preLoadedGroupId = gid;
    instanceData.preLoadedTabId = preloadedTab.id;
    instances[instanceName] = instanceData;
    tabsNavigatingToPreloaded.delete(preloadedTab.id);
  } else {
    await tabGroupsUpdate(preLoadedGroupId, { collapsed: true });
    await chrome.tabGroups.move(preLoadedGroupId, { index: -1 });
    if (!instanceData.preLoadedTabId) {
      const preloadedTab = await chrome.tabs.create({
        url: getBlankDoUrl(instanceName),
        windowId,
        active: false
      });
      tabsNavigatingToPreloaded.add(preloadedTab.id);
      await tabsGroup({ tabIds: [preloadedTab.id], groupId: preLoadedGroupId });
      await chrome.tabGroups.move(preLoadedGroupId, { index: -1 });
      instanceData.preLoadedTabId = preloadedTab.id;
      instances[instanceName] = instanceData;
      tabsNavigatingToPreloaded.delete(preloadedTab.id);
    }
  }

    await setWindowState(windowId, { preLoadedGroupId, instances });
  } finally {
    delete preloadCreationLock[lockKey];
  }
}

/** Ensure one pre-loaded tab exists for this instance (e.g. after user moved it out or last pre-loaded tab closed) */
async function ensurePreLoadedTabForInstance(instanceName, windowId) {
  const lockKey = `${windowId}_${instanceName}`;
  if (preloadRefillLock[lockKey]) return;
  preloadRefillLock[lockKey] = true;
  try {
    const state = await getWindowState(windowId);
    let { preLoadedGroupId, instances } = state;
    const instanceData = instances[instanceName];
    if (!instanceData) return;
    if (instanceData.preLoadedTabId) {
      try {
        const tab = await new Promise(resolve => chrome.tabs.get(instanceData.preLoadedTabId, t => resolve(t)));
        if (tab && tab.id) return; // still exists
      } catch (_) {}
    }
    // If we have a group id, verify it still exists (browser removes group when last tab is closed)
    if (preLoadedGroupId != null && !(await tabGroupGet(preLoadedGroupId))) preLoadedGroupId = null;

    const preloadedTab = await chrome.tabs.create({
      url: getBlankDoUrl(instanceName),
      windowId,
      active: false
    });
    tabsNavigatingToPreloaded.add(preloadedTab.id);
    if (!preLoadedGroupId) {
      const gid = await tabsGroup({ tabIds: [preloadedTab.id] });
      if (typeof gid !== 'number') {
        tabsNavigatingToPreloaded.delete(preloadedTab.id);
        return;
      }
      await tabGroupsUpdate(gid, { title: PRELOADED_GROUP_TITLE, collapsed: true });
      await chrome.tabGroups.move(gid, { index: -1 });
      preLoadedGroupId = gid;
    } else {
      await tabsGroup({ tabIds: [preloadedTab.id], groupId: preLoadedGroupId });
      await chrome.tabGroups.move(preLoadedGroupId, { index: -1 });
    }
    instanceData.preLoadedTabId = preloadedTab.id;
    instances[instanceName] = instanceData;
    tabsNavigatingToPreloaded.delete(preloadedTab.id);
    await setWindowState(windowId, { preLoadedGroupId, instances });
  } finally {
    delete preloadRefillLock[lockKey];
  }
}

/** Promisify tabs.move and tabs.update for reliable await in all environments */
function tabsMove(tabId, moveProperties) {
  return new Promise((resolve, reject) => {
    chrome.tabs.move(tabId, moveProperties, (result) => {
      if (chrome.runtime.lastError) reject(chrome.runtime.lastError);
      else resolve(result);
    });
  });
}
function tabsUpdate(tabId, updateProperties) {
  return new Promise((resolve, reject) => {
    chrome.tabs.update(tabId, updateProperties, (tab) => {
      if (chrome.runtime.lastError) reject(chrome.runtime.lastError);
      else resolve(tab);
    });
  });
}

/** Swap blank tab in instance group with pre-loaded tab; then set blank to blank.do and focus pre-loaded */
async function swapBlankWithPreloaded(blankTabId, instanceName, windowId) {
  const state = await getWindowState(windowId);
  const instanceData = state.instances[instanceName];
  if (!instanceData || !instanceData.preLoadedTabId || !state.preLoadedGroupId) return;

  const preLoadedTabId = instanceData.preLoadedTabId;
  let instanceGroupId = instanceData.groupId;
  swapInProgress = true;
  try {
    const blankTab = await new Promise(resolve => chrome.tabs.get(blankTabId, t => resolve(t)));
    const blankIndex = blankTab.index;
    const windowId_ = blankTab.windowId;

    // 1) Move the blank into the pre-loaded group first so the pre-loaded group is never empty
    await tabsGroup({ tabIds: [blankTabId], groupId: state.preLoadedGroupId });
    await chrome.tabGroups.move(state.preLoadedGroupId, { index: -1 });

    // 2) Put the pre-loaded tab in the instance group (group may have been removed if blank was the only tab – create if needed)
    let instanceGroupExists = instanceGroupId != null && (await tabGroupGet(instanceGroupId));
    if (!instanceGroupExists) {
      const newGid = await tabsGroup({ tabIds: [preLoadedTabId] });
      if (typeof newGid === 'number') {
        instanceGroupId = newGid;
        instanceData.groupId = newGid;
        state.instances[instanceName] = instanceData;
        await setWindowState(windowId, state);
        setGroupTitleWithRetries(newGid, instanceName);
      }
    } else {
      await tabsGroup({ tabIds: [preLoadedTabId], groupId: instanceGroupId });
    }
    await tabsMove(preLoadedTabId, { windowId: windowId_, index: blankIndex });
    await tabsUpdate(preLoadedTabId, { active: true });

    // 3) Update state: the tab in the pre-loaded group (the former blank) is now the pre-loaded tab
    instanceData.preLoadedTabId = blankTabId;
    state.instances[instanceName] = instanceData;
    await setWindowState(windowId, state);

    // 4) Navigate the blank tab to blank.do in the background (after focus so it doesn't steal focus)
    tabsNavigatingToPreloaded.add(blankTabId);
    await tabsUpdate(blankTabId, { url: getBlankDoUrl(instanceName) });

    // 5) Ask content script to inject a <script> tag (once) that dispatches Ctrl+Option+A to open the All menu.
    setTimeout(function () {
      chrome.tabs.sendMessage(preLoadedTabId, { type: 'injectCtrlOptionA' }).catch(function () {});
    }, 2000);
  } finally {
    swapInProgress = false;
    tabsNavigatingToPreloaded.delete(blankTabId);
  }
}

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  try {
    if (swapInProgress) return;

    // User moved a tab out of the pre-loaded group – ensure we still have one pre-loaded tab for that instance
    if (changeInfo.groupId !== undefined && tab.windowId) {
      const state = await getWindowState(tab.windowId);
      if (state.preLoadedGroupId != null) {
        const nowInPreloaded = tab.groupId === state.preLoadedGroupId;
        const wasPreloadedTab = Object.values(state.instances || {}).some(
          d => d.preLoadedTabId === tabId
        );
        if (wasPreloadedTab && !nowInPreloaded) {
          const instanceName = Object.entries(state.instances || {}).find(
            ([_, d]) => d.preLoadedTabId === tabId
          )?.[0];
          if (instanceName) {
            const inst = state.instances[instanceName];
            inst.preLoadedTabId = null;
            state.instances[instanceName] = inst;
            await setWindowState(tab.windowId, state);
            // Only refill when instance group still exists and has tabs (same as onRemoved – closing the tab also fires this path)
            const instanceGroupId = inst.groupId;
            let shouldRefill = false;
            if (instanceGroupId && (await tabGroupGet(instanceGroupId))) {
              const tabsInInstanceGroup = await new Promise(resolve => chrome.tabs.query({ groupId: instanceGroupId }, resolve));
              shouldRefill = tabsInInstanceGroup.length > 0;
            }
            if (shouldRefill) {
              await ensurePreLoadedTabForInstance(instanceName, tab.windowId);
            }
          }
          return;
        }
      }
      // Tab just joined an instance group with a blank URL – swap only if truly a blank new tab (not "open link in new tab" which has pendingUrl)
      const instanceNameForSwap = state && findInstanceByGroupId(state, tab.groupId);
      const urlForSwap = tab.url || changeInfo.url || '';
      const pendingUrl = tab.pendingUrl || changeInfo.pendingUrl || '';
      if (instanceNameForSwap && isBlankNewTabUrl(urlForSwap) && isBlankNewTabUrl(pendingUrl) && !Object.values(state.instances || {}).some(d => d.preLoadedTabId === tabId)) {
        await swapBlankWithPreloaded(tabId, instanceNameForSwap, tab.windowId);
        return;
      }
    }

    const url = changeInfo.url || tab.url;
    const instanceName = getInstanceName(url);
    if (!instanceName) return;

    // Never move tabs that are on blank.do into the instance group – they belong in pre-loaded
    if (isBlankDoUrl(url)) return;

    // Tab we're currently moving to pre-loaded – don't move it to instance group
    if (tabsNavigatingToPreloaded.has(tabId)) return;
    if (tab.groupId > -1) {
      const state = await getWindowState(tab.windowId);
      if (state.preLoadedGroupId && tab.groupId === state.preLoadedGroupId) return;
    }

    await ensureInstanceGroupOnly(instanceName, tabId, tab.windowId);

    // Time-based fallback: if this instance has had a group for 10+ seconds but no pre-loaded tab yet, create one
    const state = await getWindowState(tab.windowId);
    const inst = state.instances && state.instances[instanceName];
    if (inst && !inst.preLoadedTabId && (Date.now() - (inst.firstSeenAt || 0)) >= PRELOAD_FALLBACK_MS) {
      await ensurePreLoadedForInstanceAfterSession(instanceName, tab.windowId);
    }
  } catch (e) {
    console.error('[ServiceNow Tab Groups] onUpdated:', e);
  }
});

chrome.tabs.onCreated.addListener(async (tab) => {
  if (swapInProgress) return;
  if (tab.groupId === undefined || tab.groupId < 0) return;

  const state = await getWindowState(tab.windowId);
  const instanceName = findInstanceByGroupId(state, tab.groupId);
  if (!instanceName) return;

  const url = tab.url || tab.pendingUrl || '';
  if (!isBlankNewTabUrl(url)) return;
  if (tab.pendingUrl && !isBlankNewTabUrl(tab.pendingUrl)) return;

  await swapBlankWithPreloaded(tab.id, instanceName, tab.windowId);
});

chrome.tabs.onRemoved.addListener(async (tabId, removeInfo) => {
  if (removeInfo.isWindowClosing) return;
  const winId = removeInfo.windowId;
  const all = await getStorage();
  for (const key of Object.keys(all)) {
    if (!key.startsWith('window_')) continue;
    const windowId = parseInt(key.replace('window_', ''), 10);
    if (winId != null && winId !== windowId) continue;
    const state = all[key];
    if (!state || !state.instances) continue;
    for (const [instanceName, data] of Object.entries(state.instances)) {
      if (data.preLoadedTabId === tabId) {
        data.preLoadedTabId = null;
        state.instances[instanceName] = data;
        // If the pre-loaded group no longer exists (last tab closed), clear it so refill creates a new group
        if (state.preLoadedGroupId != null) {
          const groupStillExists = await tabGroupGet(state.preLoadedGroupId);
          if (!groupStillExists) state.preLoadedGroupId = null;
        }
        await setWindowState(windowId, state);
        // Only refill when this instance's group still exists and has at least one tab
        const instanceGroupId = data.groupId;
        let shouldRefill = false;
        if (instanceGroupId && (await tabGroupGet(instanceGroupId))) {
          const tabsInInstanceGroup = await new Promise(resolve => chrome.tabs.query({ groupId: instanceGroupId }, resolve));
          shouldRefill = tabsInInstanceGroup.length > 0;
        }
        if (shouldRefill) {
          await ensurePreLoadedTabForInstance(instanceName, winId != null ? winId : windowId);
        }
        return;
      }
    }
  }
});

// Session established on a ServiceNow tab (g_user_date_format) – ensure pre-loaded group/tab for that instance.
// Use msg.url (from content script) so we get the correct instance when the script runs in a frame.
// Return the Promise so MV3 keeps the service worker alive until pre-loaded creation finishes.
chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg.type !== 'sessionEstablished') return;
  const instanceName = getInstanceName(msg.url || (sender.tab && sender.tab.url));
  if (!instanceName) return;
  let windowId = sender.tab && sender.tab.windowId;
  if (windowId == null && msg.url) {
    return new Promise((resolve) => {
      chrome.tabs.query({ url: msg.url }, (tabs) => {
        if (tabs && tabs[0]) {
          ensurePreLoadedForInstanceAfterSession(instanceName, tabs[0].windowId).then(resolve).catch(resolve);
        } else resolve();
      });
    });
  }
  if (windowId == null) return;
  const key = windowId + '_' + instanceName;
  const now = Date.now();
  if (lastSessionByKey[key] && (now - lastSessionByKey[key]) < SESSION_DEBOUNCE_MS) return;
  lastSessionByKey[key] = now;
  return ensurePreLoadedForInstanceAfterSession(instanceName, windowId);
});

// Startup: ensure any existing ServiceNow tabs get grouped (instance group only; pre-loaded after session)
chrome.runtime.onStartup.addListener(() => {
  chrome.tabs.query({ url: '*://*.service-now.com/*' }, tabs => {
    tabs.forEach(tab => {
      const instanceName = getInstanceName(tab.url);
      if (instanceName && !tabsNavigatingToPreloaded.has(tab.id)) {
        ensureInstanceGroupOnly(instanceName, tab.id, tab.windowId);
      }
    });
  });
});
