const els = {
  tabInfo: document.getElementById('tab-info'),
  bindSource: document.getElementById('bind-source'),
  bindTarget: document.getElementById('bind-target'),
  orKey: document.getElementById('or-key'),
  saveKey: document.getElementById('save-key'),
  rawTokens: document.getElementById('raw-tokens'),
  compactedTokens: document.getElementById('compacted-tokens'),
  savedPct: document.getElementById('saved-pct'),
  relayCount: document.getElementById('relay-count'),
  triggerRelay: document.getElementById('trigger-relay'),
  status: document.getElementById('status')
};

function setStatus(msg) {
  els.status.textContent = msg;
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab || null;
}

async function refreshUI() {
  const data = await chrome.storage.local.get({
    sourceTabId: null,
    targetTabId: null,
    openRouterKey: '',
    telemetry: {
      totalRawTokens: 0,
      totalCompactedTokens: 0,
      relayCount: 0
    }
  });

  els.tabInfo.textContent = `Source: ${data.sourceTabId ?? 'none'} | Target: ${data.targetTabId ?? 'none'}`;
  if (data.openRouterKey && !els.orKey.value) {
    els.orKey.value = data.openRouterKey;
  }

  const raw = data.telemetry.totalRawTokens || 0;
  const comp = data.telemetry.totalCompactedTokens || 0;
  const saved = raw > 0 ? Math.max(0, Math.round(((raw - comp) / raw) * 100)) : 0;

  els.rawTokens.textContent = raw.toLocaleString();
  els.compactedTokens.textContent = comp.toLocaleString();
  els.savedPct.textContent = `${saved}%`;
  els.relayCount.textContent = String(data.telemetry.relayCount || 0);
}

els.bindSource.addEventListener('click', async () => {
  const tab = await getActiveTab();
  if (!tab?.id) return;
  await chrome.storage.local.set({ sourceTabId: tab.id });
  setStatus(`Bound Source to Tab ${tab.id}`);
  refreshUI();
});

els.bindTarget.addEventListener('click', async () => {
  const tab = await getActiveTab();
  if (!tab?.id) return;
  await chrome.storage.local.set({ targetTabId: tab.id });
  setStatus(`Bound Target to Tab ${tab.id}`);
  refreshUI();
});

els.saveKey.addEventListener('click', async () => {
  const key = els.orKey.value.trim();
  await chrome.storage.local.set({ openRouterKey: key });
  setStatus('Saved OpenRouter key.');
});

els.triggerRelay.addEventListener('click', async () => {
  setStatus('Compacting state & staging...');
  const activeTab = await getActiveTab();
  const stored = await chrome.storage.local.get({ sourceTabId: null });
  const sourceId = stored.sourceTabId || activeTab?.id || null;

  let codeBlocks = [];
  if (sourceId) {
    try {
      const res = await chrome.tabs.sendMessage(sourceId, { type: 'GET_CODE_BLOCKS' });
      if (res?.codeBlocks) {
        codeBlocks = res.codeBlocks;
      }
    } catch {
      // Ignore if source tab is not listening
    }
  }

  chrome.runtime.sendMessage(
    { type: 'TRIGGER_RELAY', senderTabId: sourceId, codeBlocks },
    (resp) => {
      if (chrome.runtime.lastError) {
        setStatus(`Error: ${chrome.runtime.lastError.message}`);
        return;
      }
      if (resp?.ok) {
        setStatus(`Staged in Tab ${resp.targetTabId}`);
        refreshUI();
      } else {
        setStatus(`Failed: ${resp?.error || 'unknown error'}`);
      }
    }
  );
});

refreshUI();