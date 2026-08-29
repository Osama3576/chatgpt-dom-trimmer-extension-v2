(() => {
  // Default settings mirrored into the page's MAIN world.
  const DEFAULT_SETTINGS = {
    enabled: true,
    keepAssistantReplies: 2,
    preservePrompt: true,
  };

  // Runtime state for the early network hook.
  const STATE = {
    settings: { ...DEFAULT_SETTINGS },
    hasStarted: false,
    fetchPatched: false,
    lastBadgeAt: 0,
    lastBadgeText: '',
  };

  // Emit a badge request to the isolated content script.
  function emitBadge(text, duration = 3000) {
    const now = Date.now();
    if (text === STATE.lastBadgeText && now - STATE.lastBadgeAt < 1200) return;

    STATE.lastBadgeText = text;
    STATE.lastBadgeAt = now;

    window.dispatchEvent(
      new CustomEvent('CHATGPT_RESPONSE_TRIMMER_BADGE', {
        detail: { text, duration },
      }),
    );
  }

  // Clamp the configured pair count to a safe range.
  function sanitizeKeepCount(value) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return DEFAULT_SETTINGS.keepAssistantReplies;
    return Math.max(1, Math.min(50, Math.floor(parsed)));
  }

  // Receive settings from the isolated content script.
  function installSettingsBridge() {
    window.addEventListener('CHATGPT_RESPONSE_TRIMMER_SETTINGS', event => {
      const next = event?.detail || {};
      STATE.settings.enabled = next.enabled !== false;
      STATE.settings.keepAssistantReplies = sanitizeKeepCount(next.keepAssistantReplies);
      STATE.settings.preservePrompt = next.preservePrompt !== false;
    });
  }

  // Resolve a fetch input to an absolute URL.
  function toAbsoluteUrl(input) {
    try {
      if (typeof input === 'string') return new URL(input, location.href).toString();
      if (input instanceof URL) return input.toString();
      if (input?.url) return new URL(input.url, location.href).toString();
    } catch (_error) {
      // Ignore malformed or non-standard fetch inputs.
    }

    return '';
  }

  // Read the effective request method.
  function getRequestMethod(input, init) {
    const method = init?.method || input?.method || 'GET';
    return String(method).toUpperCase();
  }

  // Match the new paginated initial conversation endpoint.
  function isInitialConversationRequest(url, method) {
    if (method !== 'GET' || !url) return false;

    try {
      const parsed = new URL(url, location.href);
      if (parsed.origin !== location.origin) return false;

      return /^\/backend-api\/conversations\/[^/]+\/?$/i.test(parsed.pathname);
    } catch (_error) {
      return false;
    }
  }

  // Match the new lazy-loaded older-message endpoint.
  function isOlderMessagesRequest(url, method) {
    if (method !== 'GET' || !url) return false;

    try {
      const parsed = new URL(url, location.href);
      if (parsed.origin !== location.origin) return false;

      return /^\/backend-api\/conversations\/[^/]+\/messages\/?$/i.test(parsed.pathname);
    } catch (_error) {
      return false;
    }
  }

  // Return a message role only when it is user or assistant.
  function getRole(message) {
    const role = message?.author?.role;
    return role === 'user' || role === 'assistant' ? role : null;
  }

  // Detect visible non-empty text messages.
  function isVisibleTextMessage(message) {
    if (!message || typeof message !== 'object') return false;

    const role = getRole(message);
    if (!role) return false;

    if (message.metadata?.is_visually_hidden_from_conversation === true) {
      return false;
    }

    const content = message.content;
    if (!content || content.content_type !== 'text' || !Array.isArray(content.parts)) {
      return false;
    }

    return content.parts.some(part => {
      if (typeof part === 'string') return part.trim().length > 0;
      return part != null;
    });
  }

  // A complete assistant reply in the new API is normally a visible text node
  // whose end_turn flag is true. Intermediate assistant text nodes are kept in
  // the payload, but they do not count as separate replies.
  function isFinalAssistantReply(message) {
    return (
      isVisibleTextMessage(message) &&
      getRole(message) === 'assistant' &&
      message.end_turn === true
    );
  }

  // Locate complete user -> final-assistant pairs inside a flat message page.
  function findCompletePairs(messages) {
    const pairs = [];
    let pendingUserIndex = null;

    for (let index = 0; index < messages.length; index += 1) {
      const message = messages[index];

      if (isVisibleTextMessage(message) && getRole(message) === 'user') {
        pendingUserIndex = index;
        continue;
      }

      if (pendingUserIndex != null && isFinalAssistantReply(message)) {
        pairs.push({
          userIndex: pendingUserIndex,
          assistantIndex: index,
        });
        pendingUserIndex = null;
      }
    }

    // Some response variants may omit end_turn. Fall back to the last visible
    // assistant text after each user only when no complete pairs were found.
    if (pairs.length) return pairs;

    pendingUserIndex = null;
    let lastAssistantIndex = null;

    for (let index = 0; index < messages.length; index += 1) {
      const message = messages[index];
      if (!isVisibleTextMessage(message)) continue;

      const role = getRole(message);
      if (role === 'user') {
        if (pendingUserIndex != null && lastAssistantIndex != null) {
          pairs.push({ userIndex: pendingUserIndex, assistantIndex: lastAssistantIndex });
        }
        pendingUserIndex = index;
        lastAssistantIndex = null;
      } else if (role === 'assistant' && pendingUserIndex != null) {
        lastAssistantIndex = index;
      }
    }

    if (pendingUserIndex != null && lastAssistantIndex != null) {
      pairs.push({ userIndex: pendingUserIndex, assistantIndex: lastAssistantIndex });
    }

    return pairs;
  }

  // Trim the new paginated initial payload while preserving every internal
  // system/tool/reasoning message that belongs to the kept suffix.
  function trimInitialPayload(payload) {
    if (!STATE.settings.enabled || !payload || typeof payload !== 'object') {
      return { changed: false, removedCount: 0, value: payload };
    }

    const messages = payload.messages;
    if (!Array.isArray(messages) || !messages.length) {
      return { changed: false, removedCount: 0, value: payload };
    }

    const pairs = findCompletePairs(messages);
    if (!pairs.length) {
      return { changed: false, removedCount: 0, value: payload };
    }

    const selectedPairs = pairs.slice(-STATE.settings.keepAssistantReplies);
    const firstPair = selectedPairs[0];

    let startIndex = STATE.settings.preservePrompt
      ? firstPair.userIndex
      : firstPair.assistantIndex;

    startIndex = Math.max(0, Math.min(startIndex, messages.length - 1));

    const removedCount = startIndex;
    if (removedCount > 0) {
      payload.messages = messages.slice(startIndex);
    }

    // ChatGPT now lazy-loads older messages while scrolling upward. Once the
    // requested recent window is loaded, report that there is no previous page
    // so the UI does not keep fetching and re-growing the DOM.
    if (payload.page_info && typeof payload.page_info === 'object') {
      payload.page_info.has_previous_page = false;

      const firstKeptId = payload.messages?.[0]?.id;
      if (firstKeptId) {
        payload.page_info.start_cursor = firstKeptId;
      }
    }

    return {
      changed: removedCount > 0,
      removedCount,
      value: payload,
    };
  }

  // If ChatGPT still requests an older page, return an empty older page and
  // mark history as exhausted. This prevents scroll-up pagination from adding
  // old messages back into the page.
  function trimOlderMessagesPayload(payload) {
    if (!STATE.settings.enabled || !payload || typeof payload !== 'object') {
      return { changed: false, removedCount: 0, value: payload };
    }

    if (!Array.isArray(payload.messages)) {
      return { changed: false, removedCount: 0, value: payload };
    }

    const removedCount = payload.messages.length;
    payload.messages = [];

    if (payload.page_info && typeof payload.page_info === 'object') {
      payload.page_info.has_previous_page = false;
    }

    return {
      changed: removedCount > 0,
      removedCount,
      value: payload,
    };
  }

  // Patch only the JSON/text readers of a relevant fetch response.
  function patchResponse(response, kind) {
    if (!response || response.__chatgptPaginationTrimmerPatched) return response;

    const originalJson = response.json.bind(response);
    const originalText = response.text.bind(response);
    const originalClone = response.clone.bind(response);

    Object.defineProperty(response, '__chatgptPaginationTrimmerPatched', {
      value: true,
      configurable: false,
      enumerable: false,
      writable: false,
    });

    function transform(value) {
      return kind === 'history'
        ? trimOlderMessagesPayload(value)
        : trimInitialPayload(value);
    }

    response.json = async () => {
      const value = await originalJson();
      const result = transform(value);

      if (result.changed) {
        const label = kind === 'history' ? 'History blocked' : `Trimmed ${result.removedCount}`;
        emitBadge(label, 3000);
      }

      return result.value;
    };

    response.text = async () => {
      const text = await originalText();

      try {
        const value = JSON.parse(text);
        const result = transform(value);

        if (!result.changed) return text;

        const label = kind === 'history' ? 'History blocked' : `Trimmed ${result.removedCount}`;
        emitBadge(label, 3000);
        return JSON.stringify(result.value);
      } catch (_error) {
        return text;
      }
    };

    response.clone = () => patchResponse(originalClone(), kind);
    return response;
  }

  // Patch fetch at document_start. Unlike the old version, this hook targets
  // only the two paginated conversation endpoints observed in the current HAR.
  function installFetchHook() {
    if (STATE.fetchPatched || typeof window.fetch !== 'function') return;
    STATE.fetchPatched = true;

    const originalFetch = window.fetch.bind(window);

    window.fetch = async (...args) => {
      const url = toAbsoluteUrl(args[0]);
      const method = getRequestMethod(args[0], args[1]);
      const initialRequest = isInitialConversationRequest(url, method);
      const historyRequest = isOlderMessagesRequest(url, method);

      const response = await originalFetch(...args);

      if (!STATE.settings.enabled || !response.ok) return response;
      if (initialRequest) return patchResponse(response, 'initial');
      if (historyRequest) return patchResponse(response, 'history');

      return response;
    };
  }

  // Start the page-level hook once.
  function init() {
    if (STATE.hasStarted) return;
    STATE.hasStarted = true;

    installSettingsBridge();
    installFetchHook();
  }

  init();
})();
