(() => {
  // Default settings mirrored into the page context.
  const DEFAULT_SETTINGS = {
    enabled: true,
    keepAssistantReplies: 2,
    preservePrompt: true,
    showBadge: true,
  };

  // Runtime state for settings, badges, and lightweight live DOM trimming.
  const STATE = {
    settings: { ...DEFAULT_SETTINGS },
    badge: null,
    badgeTimer: null,
    queuedBadge: null,
    hasStarted: false,
    domObserver: null,
    domTrimTimer: null,
    domTrimRunning: false,
  };

  // Create the floating badge only once.
  function createBadge() {
    let badge = document.getElementById('chatgpt-dom-trimmer-badge');
    if (badge) return badge;

    badge = document.createElement('div');
    badge.id = 'chatgpt-dom-trimmer-badge';
    badge.style.cssText = [
      'position:fixed',
      'right:18px',
      'bottom:18px',
      'z-index:2147483647',
      'background:rgba(34,197,94,0.96)',
      'color:#ffffff',
      'border:1px solid rgba(255,255,255,0.16)',
      'border-radius:999px',
      'padding:8px 12px',
      'font:12px/1.2 Arial,sans-serif',
      'backdrop-filter:blur(10px)',
      'box-shadow:0 8px 28px rgba(0,0,0,0.25)',
      'pointer-events:none',
      'display:none',
    ].join(';');

    document.documentElement.appendChild(badge);
    return badge;
  }

  // Hide the badge without removing it.
  function hideBadge(clearQueuedBadge = false) {
    clearTimeout(STATE.badgeTimer);
    STATE.badgeTimer = null;

    if (!STATE.badge) {
      STATE.badge = document.getElementById('chatgpt-dom-trimmer-badge');
    }

    if (STATE.badge) STATE.badge.style.display = 'none';
    if (clearQueuedBadge) STATE.queuedBadge = null;
  }

  // Render badge text immediately.
  function renderBadge(text) {
    STATE.badge = STATE.badge || createBadge();
    STATE.badge.textContent = text;
    STATE.badge.style.display = 'block';
  }

  // Show a temporary badge and queue one later badge if needed.
  function showTemporaryBadge(text, duration = 3000) {
    if (!STATE.settings.showBadge) return;

    if (STATE.badgeTimer) {
      STATE.queuedBadge = { text, duration };
      return;
    }

    renderBadge(text);

    STATE.badgeTimer = window.setTimeout(() => {
      hideBadge();

      if (STATE.queuedBadge) {
        const next = STATE.queuedBadge;
        STATE.queuedBadge = null;
        showTemporaryBadge(next.text, next.duration);
      }
    }, duration);
  }

  // Remove the badge completely when the extension is disabled.
  function removeBadge() {
    clearTimeout(STATE.badgeTimer);
    STATE.badgeTimer = null;
    STATE.queuedBadge = null;

    const badge = document.getElementById('chatgpt-dom-trimmer-badge');
    if (badge) badge.remove();
    STATE.badge = null;
  }

  // Mirror settings from extension storage into the page's MAIN world.
  function dispatchSettingsToPage() {
    window.dispatchEvent(
      new CustomEvent('CHATGPT_RESPONSE_TRIMMER_SETTINGS', {
        detail: {
          enabled: STATE.settings.enabled,
          keepAssistantReplies: STATE.settings.keepAssistantReplies,
          preservePrompt: STATE.settings.preservePrompt,
        },
      }),
    );
  }

  // Load the latest settings from extension storage.
  async function loadSettings() {
    const stored = await chrome.storage.local.get(DEFAULT_SETTINGS);
    STATE.settings = { ...DEFAULT_SETTINGS, ...stored };
  }

  // Listen for badge events emitted by the MAIN-world network hook.
  function installBadgeBridge() {
    window.addEventListener('CHATGPT_RESPONSE_TRIMMER_BADGE', event => {
      const detail = event?.detail || {};
      const text = typeof detail.text === 'string' ? detail.text : '';
      const duration = Number.isFinite(detail.duration) ? detail.duration : 3000;
      if (text) showTemporaryBadge(text, duration);
    });
  }

  // Return the currently rendered ChatGPT conversation turn articles.
  function getTurnNodes() {
    return [...document.querySelectorAll('article[data-testid^="conversation-turn-"]')];
  }

  // Detect the role of a rendered turn.
  function getTurnRole(turn, fallbackIndex) {
    const direct = turn.getAttribute?.('data-message-author-role');
    if (direct === 'user' || direct === 'assistant') return direct;

    const nested = turn.querySelector?.('[data-message-author-role]')
      ?.getAttribute?.('data-message-author-role');
    if (nested === 'user' || nested === 'assistant') return nested;

    const srText = (turn.querySelector?.('h6.sr-only')?.textContent || '').toLowerCase();
    if (srText.includes('assistant') || srText.includes('chatgpt')) return 'assistant';
    if (srText.includes('user') || srText.includes('you')) return 'user';

    return fallbackIndex % 2 === 0 ? 'user' : 'assistant';
  }

  // Keep only the configured recent rendered pairs. Because ChatGPT now loads
  // only a small page of messages, this DOM pass stays lightweight even while
  // new messages are being appended live.
  function trimLiveDom() {
    if (!STATE.settings.enabled || STATE.domTrimRunning) return;
    STATE.domTrimRunning = true;

    try {
      const turns = getTurnNodes();
      if (!turns.length) return;

      const roles = turns.map((turn, index) => getTurnRole(turn, index));
      const assistantIndexes = [];

      for (let index = 0; index < roles.length; index += 1) {
        if (roles[index] === 'assistant') assistantIndexes.push(index);
      }

      if (assistantIndexes.length <= STATE.settings.keepAssistantReplies) return;

      const keptAssistantIndexes = assistantIndexes.slice(-STATE.settings.keepAssistantReplies);
      let cutoffIndex = keptAssistantIndexes[0];

      if (STATE.settings.preservePrompt) {
        for (let index = cutoffIndex - 1; index >= 0; index -= 1) {
          if (roles[index] === 'user') {
            cutoffIndex = index;
            break;
          }
        }
      }

      let removed = 0;
      for (let index = 0; index < cutoffIndex; index += 1) {
        const turn = turns[index];
        if (!turn?.isConnected) continue;
        turn.remove();
        removed += 1;
      }

      if (removed > 0) showTemporaryBadge(`Trimmed ${removed}`, 3000);
    } finally {
      STATE.domTrimRunning = false;
    }
  }

  // Debounce live DOM trimming after relevant turn mutations.
  function scheduleLiveDomTrim(delay = 140) {
    clearTimeout(STATE.domTrimTimer);
    STATE.domTrimTimer = window.setTimeout(trimLiveDom, delay);
  }

  // Check whether a mutation added a conversation turn or a role-bearing node.
  function mutationContainsConversationNode(mutation) {
    for (const node of mutation.addedNodes) {
      if (!(node instanceof Element)) continue;

      if (
        node.matches?.('article[data-testid^="conversation-turn-"], [data-message-author-role]') ||
        node.querySelector?.('article[data-testid^="conversation-turn-"], [data-message-author-role]')
      ) {
        return true;
      }
    }

    return false;
  }

  // Observe only relevant live conversation additions. This is intentionally
  // much lighter than the original full-page DOM trimmer used before pagination.
  function installLiveDomObserver() {
    if (STATE.domObserver) return;

    STATE.domObserver = new MutationObserver(mutations => {
      if (STATE.domTrimRunning) return;
      if (mutations.some(mutationContainsConversationNode)) {
        scheduleLiveDomTrim();
      }
    });

    STATE.domObserver.observe(document.documentElement, {
      childList: true,
      subtree: true,
    });

    scheduleLiveDomTrim(400);
  }

  // Sync settings changes immediately and re-trim the small live DOM window.
  function installSettingsSync() {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local') return;

      const relevantKeys = ['enabled', 'keepAssistantReplies', 'preservePrompt', 'showBadge'];
      let changed = false;

      for (const key of relevantKeys) {
        if (!(key in changes)) continue;
        STATE.settings[key] = changes[key].newValue;
        changed = true;
      }

      if (!changed) return;

      if (!STATE.settings.enabled) removeBadge();
      dispatchSettingsToPage();
      scheduleLiveDomTrim(50);
    });
  }

  // Allow the popup Apply button to sync settings and trim the current live DOM.
  function installMessageBridge() {
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (message?.type !== 'CHATGPT_DOM_TRIMMER_APPLY') return false;

      dispatchSettingsToPage();
      scheduleLiveDomTrim(0);
      sendResponse({ ok: true, mode: 'pagination-aware' });
      return false;
    });
  }

  // Start the isolated bridge once.
  async function init() {
    if (STATE.hasStarted) return;
    STATE.hasStarted = true;

    await loadSettings();
    installBadgeBridge();
    installSettingsSync();
    installMessageBridge();
    installLiveDomObserver();
    dispatchSettingsToPage();

    if (STATE.settings.enabled && STATE.settings.showBadge) {
      showTemporaryBadge('Trimmer is Working', 3000);
    }
  }

  init().catch(error => {
    console.error('[ChatGPT Response Trimmer] Init failed:', error);
  });
})();
