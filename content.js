(() => {
  // Default settings mirrored into the page context.
  const DEFAULT_SETTINGS = {
    enabled: true,
    keepAssistantReplies: 2,
    preservePrompt: true,
    showBadge: true,
  };

  // Runtime state for the isolated content script.
  const STATE = {
    settings: { ...DEFAULT_SETTINGS },
    badge: null,
    badgeTimer: null,
    queuedBadge: null,
    hasStarted: false,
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

  // Hide the badge without removing the element.
  function hideBadge(clearQueuedBadge = false) {
    clearTimeout(STATE.badgeTimer);
    STATE.badgeTimer = null;

    if (!STATE.badge) {
      STATE.badge = document.getElementById('chatgpt-dom-trimmer-badge');
    }

    if (STATE.badge) {
      STATE.badge.style.display = 'none';
    }

    if (clearQueuedBadge) {
      STATE.queuedBadge = null;
    }
  }

  // Render badge text immediately.
  function renderBadge(text) {
    STATE.badge = STATE.badge || createBadge();
    STATE.badge.textContent = text;
    STATE.badge.style.display = 'block';
  }

  // Show a temporary badge and queue later messages if needed.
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
        const nextBadge = STATE.queuedBadge;
        STATE.queuedBadge = null;
        showTemporaryBadge(nextBadge.text, nextBadge.duration);
      }
    }, duration);
  }

  // Remove the badge completely if the extension is disabled.
  function removeBadge() {
    clearTimeout(STATE.badgeTimer);
    STATE.badgeTimer = null;
    STATE.queuedBadge = null;

    const badge = document.getElementById('chatgpt-dom-trimmer-badge');
    if (badge) badge.remove();

    STATE.badge = null;
  }

  // Mirror settings from extension storage to the page context.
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

  // Listen for badge events emitted by the page-level hook.
  function installBadgeBridge() {
    window.addEventListener('CHATGPT_RESPONSE_TRIMMER_BADGE', event => {
      const detail = event?.detail || {};
      const text = typeof detail.text === 'string' ? detail.text : '';
      const duration = Number.isFinite(detail.duration) ? detail.duration : 3000;

      if (!text) return;
      showTemporaryBadge(text, duration);
    });
  }

  // Push any updated settings into the page-level hook.
  function installSettingsSync() {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local') return;

      const relevantKeys = ['enabled', 'keepAssistantReplies', 'preservePrompt', 'showBadge'];
      let hasRelevantChange = false;

      for (const key of relevantKeys) {
        if (!(key in changes)) continue;
        STATE.settings[key] = changes[key].newValue;
        hasRelevantChange = true;
      }

      if (!hasRelevantChange) return;

      if (!STATE.settings.enabled) {
        removeBadge();
      }

      dispatchSettingsToPage();
    });
  }

  // Handle manual apply from the popup by syncing current settings.
  function installMessageBridge() {
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (message?.type !== 'CHATGPT_DOM_TRIMMER_APPLY') {
        return false;
      }

      dispatchSettingsToPage();
      sendResponse({ ok: true, mode: 'pre-render', removedCount: 0 });
      return false;
    });
  }

  // Start the isolated bridge script once.
  async function init() {
    if (STATE.hasStarted) return;
    STATE.hasStarted = true;

    await loadSettings();
    installBadgeBridge();
    installSettingsSync();
    installMessageBridge();
    dispatchSettingsToPage();

    if (STATE.settings.enabled && STATE.settings.showBadge) {
      showTemporaryBadge('Trimmer is Working', 3000);
    }
  }

  init().catch(error => {
    console.error('[ChatGPT Response Trimmer] Init failed:', error);
  });
})();
