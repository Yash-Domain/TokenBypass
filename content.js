const SELECTORS = {
  userMessage: '[data-testid="user-message"]',
  assistantMessage: '.font-claude-message, [data-is-streaming]',
  codeBlocks: 'pre code',
  editorBox: 'div[contenteditable="true"].ProseMirror, div[contenteditable="true"]',
  sendButton: 'button[aria-label*="Send"]',
  stopButton: 'button[aria-label*="Stop"]'
};

const state = {
  processedAssistantCount: 0,
  cumulativeEstimatedTokens: 0,
  turns: [],
  latestCodeBlocks: new Map(),
  isStreaming: false
};

function estimateTokens(text) {
  return Math.ceil((text || '').length / 4);
}

function hashString(str) {
  let hash = 2166136261;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

function getCodeBlockKey(codeText) {
  const lines = codeText.split('\n').map(l => l.trim()).filter(Boolean);
  const firstLine = lines[0] || '';

  const fileMatch = firstLine.match(/^(?:\/\/|#|\/\*|--)\s*(?:file:\s*)?([A-Za-z0-9_./-]+\.[A-Za-z0-9]+)/i);
  if (fileMatch) {
    return `file:${fileMatch[1].toLowerCase()}`;
  }

  const sigLine = lines.find(l =>
    /^(export\s+)?(async\s+)?(function|class|def|struct|interface|const\s+\w+\s*=)/i.test(l)
  );
  if (sigLine) {
    return `sig:${sigLine.slice(0, 80)}`;
  }

  return `hash:${hashString(codeText)}`;
}

function extractLatestTurn() {
  const userNodes = Array.from(document.querySelectorAll(SELECTORS.userMessage));
  const assistantNodes = Array.from(document.querySelectorAll(SELECTORS.assistantMessage));

  if (assistantNodes.length <= state.processedAssistantCount) {
    return null;
  }

  const newAssistantNodes = assistantNodes.slice(state.processedAssistantCount);
  const newTurns = [];

  newAssistantNodes.forEach((assistantEl, idx) => {
    const turnIndex = state.processedAssistantCount + idx;
   const precedingUsers = userNodes.filter(
  u => (u.compareDocumentPosition(assistantEl) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
);
const matchedUser = precedingUsers[precedingUsers.length - 1] || userNodes[turnIndex];
const userPrompt = matchedUser ? matchedUser.innerText.trim() : '';
    // Clone assistant node so we can separate prose from <pre><code> blocks cleanly
    const clone = assistantEl.cloneNode(true);
    const codeEls = Array.from(clone.querySelectorAll(SELECTORS.codeBlocks));
    const extractedBlocks = [];

    codeEls.forEach((codeEl, cIdx) => {
      const rawCode = codeEl.innerText;
      const key = getCodeBlockKey(rawCode, cIdx);
      const blockObj = {
        key,
        code: rawCode,
        tokens: estimateTokens(rawCode)
      };
      state.latestCodeBlocks.set(key, blockObj);
      extractedBlocks.push(blockObj);

      // Remove code text from prose summary text to avoid double-counting prose vs code
      const preParent = codeEl.closest('pre');
      if (preParent) {
        preParent.remove();
      }
    });

    const assistantProse = clone.innerText.trim();
    const turnTokens = estimateTokens(userPrompt) + estimateTokens(assistantProse) +
      extractedBlocks.reduce((sum, b) => sum + b.tokens, 0);

    state.cumulativeEstimatedTokens += turnTokens;

    const turnRecord = {
      turnNumber: turnIndex + 1,
      userPrompt,
      assistantProse,
      codeBlockCount: extractedBlocks.length,
      estimatedTokens: turnTokens
    };

    newTurns.push(turnRecord);
    state.turns.push(turnRecord);
  });

  state.processedAssistantCount = assistantNodes.length;
  return newTurns;
}

function scanCurrentDOM() {
  const userNodes = document.querySelectorAll(SELECTORS.userMessage);
  const assistantNodes = document.querySelectorAll(SELECTORS.assistantMessage);
  const codeNodes = document.querySelectorAll(SELECTORS.codeBlocks);
  const editorNode = document.querySelector(SELECTORS.editorBox);
  const sendBtn = document.querySelector(SELECTORS.sendButton);
  const stopBtn = document.querySelector(SELECTORS.stopButton);

  let totalChars = 0;
  userNodes.forEach(n => (totalChars += n.innerText.length));
  assistantNodes.forEach(n => (totalChars += n.innerText.length));

  const report = {
    url: window.location.href,
    userTurnsDetected: userNodes.length,
    assistantTurnsDetected: assistantNodes.length,
    codeBlocksDetected: codeNodes.length,
    uniqueDeduplicatedCodeBlocks: state.latestCodeBlocks.size,
    editorFound: Boolean(editorNode),
    sendButtonFound: Boolean(sendBtn),
    isCurrentlyStreaming: Boolean(stopBtn),
    estimatedTokens: Math.ceil(totalChars / 4)
  };

  console.group('[ContextRelay] Stage 2 DOM Diagnostic');
  console.table(report);
  console.groupEnd();

  return report;
}

function handleStreamingTransition() {
  const stopVisible = Boolean(document.querySelector(SELECTORS.stopButton));

  if (stopVisible && !state.isStreaming) {
    state.isStreaming = true;
    console.log('[ContextRelay] Streaming started...');
    return;
  }

  if (!stopVisible && state.isStreaming) {
    state.isStreaming = false;
    const captured = extractLatestTurn();

    if (captured && captured.length > 0) {
      console.group('[ContextRelay] Turn Captured After Stream End');
      console.log('Captured turns:', captured);
      console.log('Cumulative estimated tokens:', state.cumulativeEstimatedTokens);
      console.log('Deduplicated code blocks:', Array.from(state.latestCodeBlocks.values()));
      console.groupEnd();

      captured.forEach((turn) => {
        chrome.runtime.sendMessage(
          {
            type: 'TURN_COMPLETED',
            turn: {
              turnNumber: turn.turnNumber,
              userPrompt: turn.userPrompt,
              assistantProse: turn.assistantProse
            }
          },
          (response) => {
            if (chrome.runtime.lastError) {
              console.warn('[ContextRelay] Send error:', chrome.runtime.lastError.message);
              return;
            }
            console.log('[ContextRelay] Background ack:', response);
          }
        );
      });
    }
  }
}

const observer = new MutationObserver(() => {
  handleStreamingTransition();
});

setTimeout(() => {
  console.log('[ContextRelay] Stage 2 content script attached.');
  scanCurrentDOM();
  // Capture existing turns once on initial load so only future completed turns trigger new logs
  extractLatestTurn();
  observer.observe(document.body, { childList: true, subtree: true });
}, 2000);

window.__contextRelayScan = scanCurrentDOM;
window.__contextRelayState = () => ({
  ...state,
  latestCodeBlocks: Array.from(state.latestCodeBlocks.entries())
});

function injectPromptIntoEditor(text) {
  const editor = document.querySelector(SELECTORS.editorBox);
  if (!editor) return false;

  editor.focus();

  // Replace ProseMirror content cleanly and notify listeners
  const lines = text.split('\n');
  editor.innerHTML = lines
    .map(line => `<p>${line.length ? line.replace(/</g, '&lt;').replace(/>/g, '&gt;') : '<br>'}</p>`)
    .join('');

  editor.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, inputType: 'insertText', data: text }));
  return true;
}

function showStagingOverlay(stats) {
  const existing = document.getElementById('context-relay-stage-bar');
  if (existing) existing.remove();

  const bar = document.createElement('div');
  bar.id = 'context-relay-stage-bar';
  bar.style.cssText = [
    'position:fixed',
    'bottom:84px',
    'right:20px',
    'z-index:99999',
    'background:#161b24',
    'color:#f3f4f6',
    'border:1px solid #374151',
    'border-radius:10px',
    'padding:10px 14px',
    'box-shadow:0 8px 24px rgba(0,0,0,0.45)',
    'font-family:system-ui,sans-serif',
    'font-size:12px',
    'display:flex',
    'align-items:center',
    'gap:10px'
  ].join(';');

  bar.innerHTML = `
    <span>Handoff staged (${stats?.rawTokens || 0} → ${stats?.compactedTokens || 0} est. tokens, ${stats?.savedPct || 0}% saved)</span>
    <button id="cr-send-now" style="background:#2563eb;color:#fff;border:none;border-radius:6px;padding:5px 10px;cursor:pointer;font-size:11.5px;">Send Now</button>
    <button id="cr-cancel-stage" style="background:#2b3242;color:#e5e7eb;border:1px solid #4b5563;border-radius:6px;padding:5px 10px;cursor:pointer;font-size:11.5px;">Edit / Dismiss</button>
  `;

  document.body.appendChild(bar);

  bar.querySelector('#cr-send-now').addEventListener('click', () => {
    const sendBtn = document.querySelector(SELECTORS.sendButton);
    if (sendBtn && !sendBtn.disabled) {
      sendBtn.click();
    }
    bar.remove();
  });

  bar.querySelector('#cr-cancel-stage').addEventListener('click', () => {
    bar.remove();
  });
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'GET_CODE_BLOCKS') {
    sendResponse({
      ok: true,
      codeBlocks: Array.from(state.latestCodeBlocks.values())
    });
    return true;
  }

  if (message?.type === 'STAGE_HANDOFF') {
    const ok = injectPromptIntoEditor(message.promptText || '');
    if (ok) {
      showStagingOverlay(message.stats);
    }
    sendResponse({ ok });
    return true;
  }
});