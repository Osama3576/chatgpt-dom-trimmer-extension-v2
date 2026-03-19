(() => {
  // Default settings copied into the page's main world.
  const DEFAULT_SETTINGS = {
    enabled: true,
    keepAssistantReplies: 2,
    preservePrompt: true,
  };

  // Runtime state for the early page hook.
  const STATE = {
    settings: { ...DEFAULT_SETTINGS },
    hasStarted: false,
    fetchPatched: false,
    jsonParsePatched: false,
    lastBadgeAt: 0,
    lastBadgeText: '',
  };

  // Emit a badge request to the isolated bridge script.
  function emitBadge(text, duration = 3000) {
    const now = Date.now();
    if (text === STATE.lastBadgeText && now - STATE.lastBadgeAt < 1200) {
      return;
    }

    STATE.lastBadgeText = text;
    STATE.lastBadgeAt = now;

    window.dispatchEvent(
      new CustomEvent('CHATGPT_RESPONSE_TRIMMER_BADGE', {
        detail: { text, duration },
      }),
    );
  }

  // Listen for settings bridged from the isolated content script.
  function installSettingsBridge() {
    window.addEventListener('CHATGPT_RESPONSE_TRIMMER_SETTINGS', event => {
      const next = event?.detail || {};

      STATE.settings.enabled = next.enabled !== false;
      STATE.settings.keepAssistantReplies = sanitizeKeepCount(next.keepAssistantReplies);
      STATE.settings.preservePrompt = next.preservePrompt !== false;
    });
  }

  // Clamp the keep count to a safe range.
  function sanitizeKeepCount(value) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) {
      return DEFAULT_SETTINGS.keepAssistantReplies;
    }

    return Math.max(1, Math.min(50, Math.floor(parsed)));
  }

  // Resolve any fetch-like URL into an absolute URL string.
  function toAbsoluteUrl(input) {
    try {
      if (typeof input === 'string') {
        return new URL(input, location.href).toString();
      }

      if (input instanceof URL) {
        return input.toString();
      }

      if (input?.url) {
        return new URL(input.url, location.href).toString();
      }
    } catch (_error) {
      // Ignore URL parsing failures and treat the request as irrelevant.
    }

    return '';
  }

  // Detect requests that are likely to carry conversation payloads.
  function isLikelyConversationRequest(url) {
    if (!url) return false;

    try {
      const parsed = new URL(url, location.href);
      if (parsed.origin !== location.origin) return false;

      const path = parsed.pathname.toLowerCase();
      if (/\/backend-(api|anon)\/(conversation|conversations)(\/|$)/.test(path)) {
        return true;
      }

      if (/\/(conversation|conversations)(\/|$)/.test(path)) {
        return true;
      }

      if (path.includes('/messages') && path.includes('/conversation')) {
        return true;
      }
    } catch (_error) {
      return false;
    }

    return false;
  }

  // Normalize a role string into the small set we care about.
  function normalizeRole(role) {
    if (typeof role !== 'string') return null;
    const value = role.toLowerCase();
    if (value === 'assistant' || value === 'user') return value;
    return null;
  }

  // Read a role from a variety of message-like shapes used by chat payloads.
  function getRoleFromMessageLike(node) {
    if (!node || typeof node !== 'object') return null;

    const directCandidates = [
      node.author?.role,
      node.message?.author?.role,
      node.role,
      node.message?.role,
      node.node?.message?.author?.role,
    ];

    for (const candidate of directCandidates) {
      const normalized = normalizeRole(candidate);
      if (normalized) return normalized;
    }

    return null;
  }

  // Return a canonical message object regardless of wrapper shape.
  function getMessageObject(node) {
    if (!node || typeof node !== 'object') return null;
    if (node.message && typeof node.message === 'object') return node.message;
    return node;
  }

  // Only visible text user/assistant messages should count as exchanges.
  function isVisibleConversationText(node) {
    const message = getMessageObject(node);
    if (!message || typeof message !== 'object') return false;

    const role = normalizeRole(message.author?.role);
    if (role !== 'assistant' && role !== 'user') return false;

    const metadata = message.metadata || {};
    if (metadata.is_visually_hidden_from_conversation === true) return false;

    const content = message.content || {};
    if (content.content_type !== 'text') return false;
    if (!Array.isArray(content.parts) || !content.parts.length) return false;

    const firstPart = content.parts[0];
    if (typeof firstPart === 'string') {
      return firstPart.trim().length > 0;
    }

    return firstPart != null;
  }

  // Deep-clone mapping nodes safely.
  function cloneValue(value) {
    if (typeof structuredClone === 'function') {
      return structuredClone(value);
    }

    return JSON.parse(JSON.stringify(value));
  }

  // Collapse consecutive visible messages with the same role.
  // For ChatGPT payloads this is important because a single assistant turn can
  // produce multiple visible assistant text nodes in a row.
  function collapseVisibleRoleRuns(entries) {
    const collapsed = [];

    for (const entry of entries) {
      const role = getRoleFromMessageLike(entry.value?.message || entry.value);
      if (!collapsed.length) {
        collapsed.push({ ...entry, role });
        continue;
      }

      const last = collapsed[collapsed.length - 1];
      if (last.role === role) {
        collapsed[collapsed.length - 1] = { ...entry, role };
      } else {
        collapsed.push({ ...entry, role });
      }
    }

    return collapsed;
  }

  // Build complete user -> assistant pairs from a visible collapsed sequence.
  function buildVisiblePairs(entries) {
    const pairs = [];
    let pendingUser = null;

    for (const entry of entries) {
      if (entry.role === 'user') {
        pendingUser = entry;
        continue;
      }

      if (entry.role === 'assistant' && pendingUser) {
        pairs.push([pendingUser, entry]);
        pendingUser = null;
      }
    }

    return pairs;
  }

  // Select the last N complete pairs and flatten them back into message order.
  function selectLastVisiblePairEntries(entries) {
    const collapsed = collapseVisibleRoleRuns(entries);
    const pairs = buildVisiblePairs(collapsed);
    if (!pairs.length) return [];

    const selectedPairs = pairs.slice(-STATE.settings.keepAssistantReplies);
    return selectedPairs.flat();
  }

  // Check whether an array looks like a sequence of visible conversation messages.
  function looksLikeVisibleMessageArray(items) {
    if (!Array.isArray(items) || items.length < 3) return false;

    const sampleIndexes = [0, 1, 2, items.length - 3, items.length - 2, items.length - 1];
    let checked = 0;
    let matched = 0;

    for (const index of sampleIndexes) {
      if (index < 0 || index >= items.length) continue;
      const value = items[index];
      if (!value || typeof value !== 'object') continue;

      checked += 1;
      if (isVisibleConversationText(value)) {
        matched += 1;
      }
    }

    return checked > 0 && matched >= Math.ceil(checked / 2);
  }

  // Trim a linear message array to the last visible complete pairs.
  function trimMessageArray(items) {
    if (!looksLikeVisibleMessageArray(items)) {
      return { changed: false, keptCount: items.length, removedCount: 0 };
    }

    const visibleEntries = [];
    for (let index = 0; index < items.length; index += 1) {
      if (isVisibleConversationText(items[index])) {
        visibleEntries.push({ id: String(index), value: items[index] });
      }
    }

    const selectedEntries = selectLastVisiblePairEntries(visibleEntries);
    if (!selectedEntries.length) {
      return { changed: false, keptCount: items.length, removedCount: 0 };
    }

    const selectedIndexes = new Set(selectedEntries.map(entry => Number(entry.id)));
    const trimmed = items.filter((_, index) => selectedIndexes.has(index));

    return {
      changed: trimmed.length !== items.length,
      keptCount: trimmed.length,
      removedCount: items.length - trimmed.length,
      value: trimmed,
    };
  }

  // Walk a mapping payload from current_node backwards, keep only the last N
  // visible user -> assistant pairs, and rebuild a minimal mapping chain.
  function trimMappingPayload(container) {
    const mapping = container?.mapping;
    const currentNodeId = container?.current_node;

    if (!mapping || typeof mapping !== 'object' || !currentNodeId || !mapping[currentNodeId]) {
      return { changed: false, keptCount: 0, removedCount: 0 };
    }

    const chain = [];
    const visitedIds = new Set();
    let cursor = currentNodeId;
    let safety = 0;

    while (cursor && mapping[cursor] && !visitedIds.has(cursor) && safety < 100000) {
      visitedIds.add(cursor);
      chain.push({ id: cursor, value: mapping[cursor] });
      cursor = mapping[cursor]?.parent || null;
      safety += 1;
    }

    chain.reverse();

    const visibleEntries = chain
      .filter(entry => isVisibleConversationText(entry.value))
      .map(entry => ({
        id: entry.id,
        value: entry.value,
        role: getRoleFromMessageLike(entry.value?.message || entry.value),
      }));

    if (!visibleEntries.length) {
      return { changed: false, keptCount: chain.length, removedCount: 0 };
    }

    const selectedVisibleEntries = selectLastVisiblePairEntries(visibleEntries);
    if (!selectedVisibleEntries.length) {
      return { changed: false, keptCount: chain.length, removedCount: 0 };
    }

    const selectedIds = selectedVisibleEntries.map(entry => entry.id);
    const selectedIdSet = new Set(selectedIds);

    // If all visible text nodes are already within the selected pair window,
    // there is nothing useful to trim.
    if (selectedIdSet.size === visibleEntries.length && visibleEntries.length === selectedIds.length) {
      return { changed: false, keptCount: chain.length, removedCount: 0 };
    }

    const rootEntry = chain[0];
    const newMapping = {};

    // Keep a synthetic root entry so the page still has a clean chain root.
    if (rootEntry) {
      const clonedRoot = cloneValue(rootEntry.value);
      clonedRoot.parent = null;
      clonedRoot.children = selectedIds.length ? [selectedIds[0]] : [];
      newMapping[rootEntry.id] = clonedRoot;
    }

    for (let index = 0; index < selectedVisibleEntries.length; index += 1) {
      const entry = selectedVisibleEntries[index];
      const cloned = cloneValue(entry.value);
      const previousId = index === 0 ? rootEntry?.id || null : selectedVisibleEntries[index - 1].id;
      const nextId = index < selectedVisibleEntries.length - 1 ? selectedVisibleEntries[index + 1].id : null;

      cloned.parent = previousId;
      cloned.children = nextId ? [nextId] : [];
      newMapping[entry.id] = cloned;
    }

    container.mapping = newMapping;
    container.current_node = selectedVisibleEntries[selectedVisibleEntries.length - 1].id;

    return {
      changed: true,
      keptCount: Object.keys(newMapping).length,
      removedCount: chain.length - Object.keys(newMapping).length,
    };
  }

  // Quickly detect whether parsed JSON text is likely to contain conversation data.
  function couldContainConversationData(text) {
    if (typeof text !== 'string' || text.length < 900) return false;

    return (
      (text.includes('"mapping"') && text.includes('"current_node"')) ||
      (text.includes('"author"') && text.includes('"assistant"') && text.includes('"user"')) ||
      text.includes('/backend-api/conversation')
    );
  }

  // Traverse an object graph and trim any supported conversation containers.
  function trimConversationPayload(root) {
    if (!STATE.settings.enabled || !root || typeof root !== 'object') {
      return { changed: false, keptCount: 0, removedCount: 0, value: root };
    }

    let changed = false;
    let keptCount = 0;
    let removedCount = 0;
    const stack = [root];
    const visited = new WeakSet();

    while (stack.length) {
      const current = stack.pop();
      if (!current || typeof current !== 'object') continue;
      if (visited.has(current)) continue;
      visited.add(current);

      const mappingResult = trimMappingPayload(current);
      if (mappingResult.changed) {
        changed = true;
        keptCount = Math.max(keptCount, mappingResult.keptCount);
        removedCount += mappingResult.removedCount;
        continue;
      }

      if (Array.isArray(current)) {
        for (const item of current) {
          if (item && typeof item === 'object') {
            stack.push(item);
          }
        }
        continue;
      }

      for (const [key, value] of Object.entries(current)) {
        if (!value || typeof value !== 'object') continue;

        if (Array.isArray(value)) {
          const arrayResult = trimMessageArray(value);
          if (arrayResult.changed) {
            current[key] = arrayResult.value;
            changed = true;
            keptCount = Math.max(keptCount, arrayResult.keptCount);
            removedCount += arrayResult.removedCount;
            continue;
          }

          for (const item of value) {
            if (item && typeof item === 'object') {
              stack.push(item);
            }
          }
          continue;
        }

        stack.push(value);
      }
    }

    return { changed, keptCount, removedCount, value: root };
  }

  // Patch a single Response instance so the page receives trimmed payloads.
  function patchResponse(response, url) {
    if (!response || response.__chatgptResponseTrimmerPatched) {
      return response;
    }

    const originalJson = response.json.bind(response);
    const originalText = response.text.bind(response);
    const originalClone = response.clone.bind(response);

    Object.defineProperty(response, '__chatgptResponseTrimmerPatched', {
      value: true,
      configurable: false,
      enumerable: false,
      writable: false,
    });

    response.json = async () => {
      const value = await originalJson();
      const result = trimConversationPayload(value);

      if (result.changed) {
        emitBadge(`Trimmed ${result.removedCount}`, 3000);
      }

      return result.value;
    };

    response.text = async () => {
      const text = await originalText();
      if (!couldContainConversationData(text)) {
        return text;
      }

      try {
        const parsed = JSON.parse(text);
        const result = trimConversationPayload(parsed);

        if (!result.changed) {
          return text;
        }

        emitBadge(`Trimmed ${result.removedCount}`, 3000);
        return JSON.stringify(result.value);
      } catch (_error) {
        return text;
      }
    };

    response.clone = () => {
      const cloned = originalClone();
      return patchResponse(cloned, url);
    };

    return response;
  }

  // Patch fetch early so relevant responses can be trimmed before the page renders them.
  function installFetchHook() {
    if (STATE.fetchPatched || typeof window.fetch !== 'function') return;
    STATE.fetchPatched = true;

    const originalFetch = window.fetch.bind(window);

    window.fetch = async (...args) => {
      const response = await originalFetch(...args);

      if (!STATE.settings.enabled) {
        return response;
      }

      const url = toAbsoluteUrl(args[0]);
      if (!isLikelyConversationRequest(url)) {
        return response;
      }

      return patchResponse(response, url);
    };
  }

  // Patch JSON.parse as a fallback for inline bootstrap data and text-based loaders.
  function installJsonParseHook() {
    if (STATE.jsonParsePatched) return;
    STATE.jsonParsePatched = true;

    const originalParse = JSON.parse;

    JSON.parse = function patchedJsonParse(text, reviver) {
      const parsed = originalParse.call(this, text, reviver);

      if (!STATE.settings.enabled || !couldContainConversationData(text)) {
        return parsed;
      }

      const result = trimConversationPayload(parsed);
      if (result.changed) {
        emitBadge(`Trimmed ${result.removedCount}`, 3000);
      }

      return result.value;
    };
  }

  // Start the page-level hook once.
  function init() {
    if (STATE.hasStarted) return;
    STATE.hasStarted = true;

    installSettingsBridge();
    installFetchHook();
    installJsonParseHook();
  }

  init();
})();
