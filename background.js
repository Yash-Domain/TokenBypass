const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';

const FREE_MODELS = [
  'meta-llama/llama-3.3-70b-instruct:free',
  'google/gemma-3-27b-it:free',
  'qwen/qwen-2.5-coder-32b-instruct:free'
];

const FLUSH_TURN_LIMIT = 3;
const FLUSH_TOKEN_LIMIT = 2500;

const DEFAULT_STORAGE = {
  openRouterKey: '',
  sourceTabId: null,
  targetTabId: null,
  tokenThreshold: 120000,
  rollingState: {
    goal: '',
    decisions: [],
    constraints: [],
    pending_task: ''
  },
  pendingQueue: [],
  pendingQueueTokens: 0,
  telemetry: {
    totalRawTokens: 0,
    totalCompactedTokens: 0,
    relayCount: 0
  }
};

function estimateTokens(text) {
  return Math.ceil((text || '').length / 4);
}

async function getStore() {
  const data = await chrome.storage.local.get(DEFAULT_STORAGE);
  return {
    ...DEFAULT_STORAGE,
    ...data,
    rollingState: { ...DEFAULT_STORAGE.rollingState, ...(data.rollingState || {}) },
    telemetry: { ...DEFAULT_STORAGE.telemetry, ...(data.telemetry || {}) }
  };
}

async function callOpenRouterWithFallback(apiKey, systemPrompt, userContent) {
  let lastError = null;

  for (const model of FREE_MODELS) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20000);

      const response = await fetch(OPENROUTER_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`,
          'HTTP-Referer': 'https://claude.ai',
          'X-Title': 'ContextRelay'
        },
        body: JSON.stringify({
          model,
          temperature: 0.1,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userContent }
          ]
        }),
        signal: controller.signal
      });

      clearTimeout(timer);

      if (response.status === 429 || response.status >= 500) {
        lastError = new Error(`Model ${model} returned HTTP ${response.status}`);
        continue;
      }

      if (!response.ok) {
        const errBody = await response.text();
        throw new Error(`OpenRouter error (${model}) ${response.status}: ${errBody}`);
      }

      const json = await response.json();
      const content = json?.choices?.[0]?.message?.content;
      if (!content) {
        throw new Error(`Empty response from ${model}`);
      }

      return { content, modelUsed: model };
    } catch (err) {
      lastError = err;
    }
  }

  throw lastError || new Error('All free OpenRouter fallback models failed.');
}

function parseStateJson(rawText, fallbackState) {
  const cleaned = rawText
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```$/i, '')
    .trim();

  try {
    const parsed = JSON.parse(cleaned);
    return {
      goal: typeof parsed.goal === 'string' ? parsed.goal : fallbackState.goal,
      decisions: Array.isArray(parsed.decisions) ? parsed.decisions : fallbackState.decisions,
      constraints: Array.isArray(parsed.constraints) ? parsed.constraints : fallbackState.constraints,
      pending_task: typeof parsed.pending_task === 'string' ? parsed.pending_task : fallbackState.pending_task
    };
  } catch {
    return fallbackState;
  }
}

async function flushPendingQueue(force = false) {
  const store = await getStore();
  if (!store.pendingQueue.length) {
    return store;
  }

  const shouldFlush =
    force ||
    store.pendingQueue.length >= FLUSH_TURN_LIMIT ||
    store.pendingQueueTokens >= FLUSH_TOKEN_LIMIT;

  if (!shouldFlush) {
    return store;
  }

  const turnsText = store.pendingQueue
    .map(t => `Turn ${t.turnNumber}\nUser: ${t.userPrompt}\nAssistant Prose: ${t.assistantProse}`)
    .join('\n---\n');

  let updatedState = store.rollingState;
  let modelUsed = 'local-fallback';

  if (store.openRouterKey && store.openRouterKey.trim().length > 0) {
    const systemPrompt = [
      'You are a technical context state-compactor. Merge new conversation turns into the existing state JSON.',
      'Rules:',
      '1. Output ONLY valid JSON with keys: "goal", "decisions", "constraints", "pending_task".',
      '2. NEVER output code blocks or source code; code blocks are handled separately.',
      '3. Keep each field concise and factual so the total JSON stays under 300 tokens.'
    ].join('\n');

    const payload = `Current State:\n${JSON.stringify(store.rollingState)}\n\nNew Turns:\n${turnsText}`;

    try {
      const res = await callOpenRouterWithFallback(store.openRouterKey.trim(), systemPrompt, payload);
      updatedState = parseStateJson(res.content, store.rollingState);
      modelUsed = res.modelUsed;
    } catch (err) {
      console.warn('[ContextRelay] Compaction fallback warning:', err.message);
      updatedState = {
        ...store.rollingState,
        goal: store.rollingState.goal || store.pendingQueue[0]?.userPrompt?.slice(0, 180) || '',
        pending_task: store.pendingQueue[store.pendingQueue.length - 1]?.assistantProse?.slice(0, 240) || store.rollingState.pending_task
      };
    }
  } else {
    updatedState = {
      ...store.rollingState,
      goal: store.rollingState.goal || store.pendingQueue[0]?.userPrompt?.slice(0, 180) || '',
      pending_task: store.pendingQueue[store.pendingQueue.length - 1]?.assistantProse?.slice(0, 240) || store.rollingState.pending_task
    };
  }

  const rawBatchTokens = store.pendingQueueTokens;
  const compactedBatchTokens = estimateTokens(JSON.stringify(updatedState));

  const nextStore = {
    ...store,
    rollingState: updatedState,
    pendingQueue: [],
    pendingQueueTokens: 0,
    telemetry: {
      ...store.telemetry,
      totalRawTokens: store.telemetry.totalRawTokens + rawBatchTokens,
      totalCompactedTokens: store.telemetry.totalCompactedTokens + compactedBatchTokens
    }
  };

  await chrome.storage.local.set({
    rollingState: nextStore.rollingState,
    pendingQueue: nextStore.pendingQueue,
    pendingQueueTokens: nextStore.pendingQueueTokens,
    telemetry: nextStore.telemetry
  });

  console.log(`[ContextRelay] State compacted via ${modelUsed}: ${rawBatchTokens} -> ~${compactedBatchTokens} prose tokens.`);
  return nextStore;
}

function buildHandoffPrompt(rollingState, codeBlocks = []) {
  const lines = [
    'Continuing from a compacted session handoff. Follow these exact state details:',
    '',
    `GOAL: ${rollingState.goal || 'Not specified'}`,
    `DECISIONS: ${rollingState.decisions.length ? rollingState.decisions.join(' | ') : 'None recorded'}`,
    `CONSTRAINTS: ${rollingState.constraints.length ? rollingState.constraints.join(' | ') : 'None recorded'}`,
    `NEXT STEP: ${rollingState.pending_task || 'Continue from current state'}`
  ];

  if (codeBlocks.length > 0) {
    lines.push('', 'LATEST VERBATIM CODE BLOCKS:');
    codeBlocks.forEach((blk, idx) => {
      lines.push(`\n--- [${idx + 1}] ${blk.key} ---\n${blk.code}`);
    });
  }

  return lines.join('\n');
}

async function waitForTabLoad(tabId, timeoutMs = 10000) {
  const tab = await chrome.tabs.get(tabId);
  if (tab.status === 'complete') return;

  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    }, timeoutMs);

    function listener(updatedId, changeInfo) {
      if (updatedId === tabId && changeInfo.status === 'complete') {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    }

    chrome.tabs.onUpdated.addListener(listener);
  });
}

async function handleRelayRequest(senderTabId, codeBlocks = []) {
  const flushedStore = await flushPendingQueue(true);
  const promptText = buildHandoffPrompt(flushedStore.rollingState, codeBlocks);

  let targetId = flushedStore.targetTabId;
  if (!targetId || targetId === senderTabId) {
    const newTab = await chrome.tabs.create({ url: '[https://claude.ai/new](https://claude.ai/new)', active: true });
    targetId = newTab.id;
  } else {
    await chrome.tabs.update(targetId, { active: true });
  }

  await waitForTabLoad(targetId);

  const rawTokens = flushedStore.telemetry.totalRawTokens;
  const compactedTokens = flushedStore.telemetry.totalCompactedTokens + estimateTokens(
    codeBlocks.map(b => b.code).join('\n')
  );
  const savedPct = rawTokens > 0
    ? Math.max(0, Math.round(((rawTokens - compactedTokens) / rawTokens) * 100))
    : 0;

  await chrome.storage.local.set({
    telemetry: {
      ...flushedStore.telemetry,
      relayCount: flushedStore.telemetry.relayCount + 1
    }
  });

  try {
    await chrome.tabs.sendMessage(targetId, {
      type: 'STAGE_HANDOFF',
      promptText,
      stats: {
        rawTokens,
        compactedTokens,
        savedPct
      }
    });
  } catch (err) {
    console.warn('[ContextRelay] Could not message target tab yet:', err.message);
  }

  return { ok: true, targetTabId: targetId, promptText };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    try {
      if (message?.type === 'TURN_COMPLETED') {
        const turn = message.turn;
        const store = await getStore();
        const turnTokens = estimateTokens(turn.userPrompt) + estimateTokens(turn.assistantProse);
        const nextQueue = [...store.pendingQueue, turn];
        const nextQueueTokens = store.pendingQueueTokens + turnTokens;

        await chrome.storage.local.set({
          pendingQueue: nextQueue,
          pendingQueueTokens: nextQueueTokens
        });

        await flushPendingQueue(false);
        sendResponse({ ok: true });
        return;
      }

      if (message?.type === 'TRIGGER_RELAY') {
        const senderTabId = message.senderTabId || sender?.tab?.id || null;
        const result = await handleRelayRequest(senderTabId, message.codeBlocks || []);
        sendResponse(result);
        return;
      }

      if (message?.type === 'GET_STATUS') {
        const store = await getStore();
        sendResponse({ ok: true, store });
        return;
      }

      sendResponse({ ok: false, error: 'Unknown message type' });
    } catch (err) {
      sendResponse({ ok: false, error: err.message });
    }
  })();

  return true;
});