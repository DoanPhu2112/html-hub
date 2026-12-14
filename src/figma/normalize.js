// Normalizes a decoded Figma Kiwi document into an ordered hierarchy with resolved:
// - parent-child ordering (fractional index `parentIndex.position`)
// - embedded images (`images/<sha1>` in ZIP)
// - binary vector blobs (`fillGeometry`, `strokeGeometry`, `vectorNetworkBlob`)
// - variable sets, variables, modes & aliases
// - paint/text styles
// - SYMBOL & COMPONENT_SET (isStateGroup) definitions + INSTANCE expansion with overrides

const MAX_INSTANCE_DEPTH = 12;
const MAX_NORMALIZED_NODES = 100_000;

export function guidKey(guid) {
  if (!guid || typeof guid !== "object") return null;
  const s = guid.sessionID ?? 0;
  const l = guid.localID ?? 0;
  return `${s}:${l}`;
}

export function hashBytesToHex(bytes) {
  if (!bytes) return null;
  if (typeof bytes === "string") return bytes.toLowerCase();
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

/** Lexicographical ASCII comparison matching Figma's fractional index ordering. */
function comparePositions(a, b) {
  const pa = a.parentIndex?.position ?? "";
  const pb = b.parentIndex?.position ?? "";
  if (pa < pb) return -1;
  if (pa > pb) return 1;
  const ga = guidKey(a.guid) || "";
  const gb = guidKey(b.guid) || "";
  return ga < gb ? -1 : ga > gb ? 1 : 0;
}

function mergeOverrideProps(base, override) {
  if (!override) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(override)) {
    if (k === "guid" || k === "guidPath" || k === "parentIndex" || k === "overrideKey" || v === undefined) continue;
    if (k === "textData" && base.textData && v && typeof v === "object") {
      out.textData = { ...base.textData, ...v };
    } else if (k === "symbolData" && base.symbolData && v && typeof v === "object") {
      out.symbolData = {
        ...base.symbolData,
        ...v,
        symbolOverrides: [
          ...(base.symbolData.symbolOverrides || []),
          ...(v.symbolOverrides || []),
        ],
      };
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Indexes `symbolOverrides` and `derivedSymbolData` by their `guidPath` key sequence.
 * Returns Map<string, object[]> where keys are joined guid strings ("s:l" or "s1:l1/s2:l2").
 */
function buildOverrideMap(list) {
  const map = new Map();
  if (!Array.isArray(list)) return map;
  for (const entry of list) {
    const guids = entry?.guidPath?.guids;
    if (!Array.isArray(guids) || !guids.length) continue;
    const key = guids.map(guidKey).filter(Boolean).join("/");
    if (!key) continue;
    const prev = map.get(key);
    map.set(key, prev ? mergeOverrideProps(prev, entry) : entry);
  }
  return map;
}

function getOverrideForPath(map, pathKeys) {
  if (!map || !map.size || !pathKeys.length) return null;
  const full = pathKeys.join("/");
  if (map.has(full)) return map.get(full);
  // Single-level fallback when overrideKey matches the leaf
  const leaf = pathKeys[pathKeys.length - 1];
  if (pathKeys.length === 1 && map.has(leaf)) return map.get(leaf);
  return null;
}

/**
 * Normalizes a parsed Figma Kiwi `message` + ZIP `entries` into a clean document model.
 */
export function normalizeFigmaDocument(message, zipEntries = new Map(), meta = null) {
  const nodeChanges = Array.isArray(message?.nodeChanges) ? message.nodeChanges : [];
  const blobs = Array.isArray(message?.blobs) ? message.blobs : [];

  const nodesById = new Map();
  const childrenByParent = new Map();
  const stylesById = new Map();
  const stylesByKey = new Map();
  const variableSets = [];
  const variableSetsByKey = new Map();
  const variableSetsById = new Map();
  const variables = [];
  const variablesByKey = new Map();
  const variablesById = new Map();
  const symbolsById = new Map();
  const symbolsByKey = new Map();
  const stateGroupsById = new Map();

  for (const node of nodeChanges) {
    if (!node || node.phase === "REMOVED") continue;
    const id = guidKey(node.guid);
    if (!id) continue;
    nodesById.set(id, node);

    const pid = guidKey(node.parentIndex?.guid);
    if (pid) {
      let arr = childrenByParent.get(pid);
      if (!arr) {
        arr = [];
        childrenByParent.set(pid, arr);
      }
      arr.push(node);
    }

    if (node.styleType) {
      stylesById.set(id, node);
      if (node.key) stylesByKey.set(node.key, node);
    }
    if (node.type === "VARIABLE_SET") {
      variableSets.push(node);
      variableSetsById.set(id, node);
      if (node.key) variableSetsByKey.set(node.key, node);
    } else if (node.type === "VARIABLE") {
      variables.push(node);
      variablesById.set(id, node);
      if (node.key) variablesByKey.set(node.key, node);
    } else if (node.type === "SYMBOL") {
      symbolsById.set(id, node);
      if (node.key) symbolsByKey.set(node.key, node);
    }
    if (node.isStateGroup) {
      stateGroupsById.set(id, node);
    }
  }

  // Sort every parent's child list by fractional position
  for (const arr of childrenByParent.values()) {
    arr.sort(comparePositions);
  }

  // Index embedded images from ZIP (`images/<sha1>` or `images/<name>`)
  const images = new Map();
  for (const [entryPath, data] of zipEntries.entries()) {
    if (!entryPath.startsWith("images/") || !data?.length) continue;
    const base = entryPath.slice("images/".length);
    const hash = base.replace(/\.[a-z0-9]+$/i, "").toLowerCase();
    images.set(hash, { path: entryPath, bytes: data, hash });
  }

  // Find DOCUMENT root and CANVAS pages
  const docNode = nodeChanges.find((n) => n?.type === "DOCUMENT") || nodesById.get("0:0") || null;
  const docId = docNode ? guidKey(docNode.guid) : "0:0";
  const allCanvases = (childrenByParent.get(docId) || []).filter((n) => n.type === "CANVAS");
  const visiblePages = allCanvases.filter((p) => !p.internalOnly);
  const internalPages = allCanvases.filter((p) => p.internalOnly);

  // Track which page each node originally belongs to
  const pageIdOfNode = new Map();
  function markPage(rootNode, pageId, depth = 0) {
    if (depth > 128) return;
    const id = guidKey(rootNode.guid);
    if (!id) return;
    pageIdOfNode.set(id, pageId);
    for (const child of childrenByParent.get(id) || []) {
      markPage(child, pageId, depth + 1);
    }
  }
  for (const page of allCanvases) {
    markPage(page, guidKey(page.guid));
  }

  // Collect visible SYMBOLs & state groups (those living on visible pages)
  const visiblePageIds = new Set(visiblePages.map((p) => guidKey(p.guid)));
  const visibleSymbolIds = new Set();
  for (const symId of symbolsById.keys()) {
    if (visiblePageIds.has(pageIdOfNode.get(symId))) visibleSymbolIds.add(symId);
  }

  let totalTreeNodes = 0;
  let prunedHiddenInstanceNodes = 0;

  function countRawSubtree(nodeId, depth = 0) {
    if (depth > 64) return 1;
    let total = 1;
    for (const c of childrenByParent.get(nodeId) || []) {
      total += countRawSubtree(guidKey(c.guid), depth + 1);
    }
    return total;
  }

  /**
   * Builds a normalized tree node. For `INSTANCE`, expands the referenced `SYMBOL`'s children
   * with `symbolOverrides` and `derivedSymbolData` applied so the rendered output matches Figma.
   */
  function buildTree(rawNode, {
    instanceDepth = 0,
    inheritedOverrides = null,
    inheritedDerived = null,
    overridePathPrefix = [],
    instanceOriginId = null,
  } = {}) {
    if (!rawNode || totalTreeNodes >= MAX_NORMALIZED_NODES) return null;
    totalTreeNodes++;

    const rawId = guidKey(rawNode.guid);
    const localKey = guidKey(rawNode.overrideKey) || rawId;
    const currentPath = overridePathPrefix.length ? [...overridePathPrefix, localKey] : [localKey];

    // Apply any inherited overrides from an enclosing INSTANCE
    let effective = rawNode;
    if (inheritedOverrides || inheritedDerived) {
      const ov = getOverrideForPath(inheritedOverrides, currentPath);
      const dv = getOverrideForPath(inheritedDerived, currentPath);
      if (dv) effective = mergeOverrideProps(effective, dv);
      if (ov) effective = mergeOverrideProps(effective, ov);
    }

    // Performance: prune hidden slots/layers inside expanded component instances after overrides are resolved.
    // Designer-authored hidden layers outside instances (instanceDepth === 0) are preserved intact.
    if (instanceDepth > 0 && effective.visible === false) {
      totalTreeNodes--;
      prunedHiddenInstanceNodes += countRawSubtree(rawId);
      return null;
    }

    // Resolve symbol reference for INSTANCE nodes
    let resolvedSymbol = null;
    let externalSymbol = false;
    let isDetachedExternal = false;
    const children = [];

    if (effective.type === "INSTANCE" && instanceDepth < MAX_INSTANCE_DEPTH) {
      const symId = guidKey(effective.symbolData?.symbolID);
      resolvedSymbol = symId ? symbolsById.get(symId) : null;
      if (resolvedSymbol) {
        const symPageId = pageIdOfNode.get(symId);
        externalSymbol = !visiblePageIds.has(symPageId);

        // Merge symbol base styling (fills, strokes, cornerRadius, stackMode, effects, clip) with instance overrides
        const mergedInstance = {
          ...resolvedSymbol,
          ...effective,
          type: "INSTANCE",
          guid: rawNode.guid,
          name: effective.name || resolvedSymbol.name,
          size: effective.size || resolvedSymbol.size,
          transform: effective.transform || rawNode.transform,
          // Keep instance's own fills/strokes if explicitly overridden, else inherit from symbol
          fillPaints: effective.fillPaints !== undefined ? effective.fillPaints : resolvedSymbol.fillPaints,
          strokePaints: effective.strokePaints !== undefined ? effective.strokePaints : resolvedSymbol.strokePaints,
          effects: effective.effects !== undefined ? effective.effects : resolvedSymbol.effects,
        };
        effective = mergedInstance;

        // Build override maps for children of this instance
        const ownOverrides = buildOverrideMap(effective.symbolData?.symbolOverrides);
        const ownDerived = buildOverrideMap(effective.derivedSymbolData);

        // Combine with any outer inherited overrides that dive deeper into this nested instance
        const combinedOverrides = new Map(ownOverrides);
        if (inheritedOverrides) {
          const prefixStr = currentPath.join("/") + "/";
          for (const [k, v] of inheritedOverrides.entries()) {
            if (k.startsWith(prefixStr)) {
              const rel = k.slice(prefixStr.length);
              const prev = combinedOverrides.get(rel);
              combinedOverrides.set(rel, prev ? mergeOverrideProps(prev, v) : v);
            }
          }
        }
        const combinedDerived = new Map(ownDerived);
        if (inheritedDerived) {
          const prefixStr = currentPath.join("/") + "/";
          for (const [k, v] of inheritedDerived.entries()) {
            if (k.startsWith(prefixStr)) {
              const rel = k.slice(prefixStr.length);
              const prev = combinedDerived.get(rel);
              combinedDerived.set(rel, prev ? mergeOverrideProps(prev, v) : v);
            }
          }
        }

        const symChildren = childrenByParent.get(symId) || [];
        for (const symChild of symChildren) {
          const built = buildTree(symChild, {
            instanceDepth: instanceDepth + 1,
            inheritedOverrides: combinedOverrides,
            inheritedDerived: combinedDerived,
            overridePathPrefix: [],
            instanceOriginId: rawId,
          });
          if (built) children.push(built);
        }
      } else {
        // Truly missing external symbol — detach gracefully as a frame with any direct children
        isDetachedExternal = true;
        externalSymbol = true;
      }
    }

    // Regular children (frames, groups, sections, symbols, booleans, or fallback detached instances)
    if (!resolvedSymbol) {
      const directChildren = childrenByParent.get(rawId) || [];
      for (const child of directChildren) {
        // Skip invisible internal variable/style nodes if any accidentally live under a page
        if (child.type === "VARIABLE" || child.type === "VARIABLE_SET") continue;
        const built = buildTree(child, {
          instanceDepth,
          inheritedOverrides,
          inheritedDerived,
          overridePathPrefix: inheritedOverrides || inheritedDerived ? currentPath : [],
          instanceOriginId,
        });
        if (built) children.push(built);
      }
    }

    return {
      guid: rawId,
      overrideKey: localKey,
      raw: effective,
      type: effective.type || "FRAME",
      name: String(effective.name || effective.type || "Layer"),
      isStateGroup: Boolean(effective.isStateGroup),
      resolvedSymbolId: resolvedSymbol ? guidKey(resolvedSymbol.guid) : null,
      externalSymbol,
      isDetachedExternal,
      insideInstance: instanceDepth > 0,
      instanceOriginId,
      children,
    };
  }

  const normalizedPages = [];
  for (const page of visiblePages) {
    const pageId = guidKey(page.guid);
    const pageChildren = [];
    for (const child of childrenByParent.get(pageId) || []) {
      if (child.type === "VARIABLE" || child.type === "VARIABLE_SET") continue;
      const built = buildTree(child);
      if (built) pageChildren.push(built);
    }
    normalizedPages.push({
      guid: pageId,
      name: String(page.name || "Page 1"),
      backgroundColor: page.backgroundColor || null,
      raw: page,
      children: pageChildren,
    });
  }

  // Fallback: if all canvases were internalOnly, include the first canvas so the file is never empty
  if (!normalizedPages.length && internalPages.length) {
    const page = internalPages[0];
    const pageId = guidKey(page.guid);
    const pageChildren = [];
    for (const child of childrenByParent.get(pageId) || []) {
      if (child.type === "VARIABLE" || child.type === "VARIABLE_SET") continue;
      const built = buildTree(child);
      if (built) pageChildren.push(built);
    }
    normalizedPages.push({
      guid: pageId,
      name: String(page.name || "Page 1"),
      backgroundColor: page.backgroundColor || null,
      raw: page,
      children: pageChildren,
    });
  }

  // Normalize variable sets & variables for W3C DTCG tokens.json export
  const normalizedVariableSets = variableSets.map((set) => {
    const setId = guidKey(set.guid);
    const setKey = set.key || setId;
    const modes = (set.variableSetModes || []).map((m) => ({
      id: guidKey(m.id),
      name: String(m.name || "Default"),
    }));
    if (!modes.length) modes.push({ id: "0:0", name: "Default" });
    return {
      id: setId,
      key: setKey,
      name: String(set.name || "Tokens"),
      modes,
      variables: [],
    };
  });
  const setLookup = new Map();
  for (const s of normalizedVariableSets) {
    setLookup.set(s.id, s);
    setLookup.set(s.key, s);
  }

  for (const v of variables) {
    const setRefKey = v.variableSetID?.assetRef?.key || guidKey(v.variableSetID?.guid);
    const targetSet = setLookup.get(setRefKey) || normalizedVariableSets[0];
    if (!targetSet) continue;
    const valuesByMode = new Map();
    for (const entry of v.variableDataValues?.entries || []) {
      const mid = guidKey(entry.modeID);
      if (mid && entry.variableData) valuesByMode.set(mid, entry.variableData);
    }
    targetSet.variables.push({
      id: guidKey(v.guid),
      key: v.key || guidKey(v.guid),
      name: String(v.name || "token"),
      description: v.description || "",
      resolvedType: v.variableResolvedType || "FLOAT",
      scopes: Array.isArray(v.variableScopes) ? v.variableScopes : [],
      valuesByMode,
    });
  }

  const varByRef = new Map();
  for (const s of normalizedVariableSets) {
    for (const v of s.variables) {
      varByRef.set(v.id, { set: s, variable: v });
      varByRef.set(v.key, { set: s, variable: v });
    }
  }

  return {
    fileName: meta?.file_name || docNode?.name || "Figma Import",
    docNode,
    pages: normalizedPages,
    blobs,
    images,
    styles: {
      byId: stylesById,
      byKey: stylesByKey,
      all: [...stylesById.values()],
    },
    variableSets: normalizedVariableSets,
    varByRef,
    visibleSymbolIds,
    symbolsById,
    stateGroupsById,
    stats: {
      rawNodeCount: nodeChanges.length,
      expandedNodeCount: totalTreeNodes,
      prunedHiddenInstanceNodes,
      internalCanvasCount: internalPages.length,
    },
  };
}
