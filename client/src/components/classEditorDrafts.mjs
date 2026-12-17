const normalizeType = type => (type || '').trim() || 'Other';

function findItem(items, itemId) {
    const item = items.find(candidate => candidate.id === itemId);
    if (!item) throw new Error('This class is no longer in the editor. Reopen Edit Classes and try again.');
    return item;
}

export function isClassDirty(item) {
    return item.originalName === undefined || item.name.trim() !== item.originalName;
}

export function hasClassDraftChanges(items, savedClasses) {
    const savedByName = new Map(savedClasses.map(candidate => [candidate.name, candidate]));
    const claimedNames = new Set();
    return items.length !== savedClasses.length || items.some(candidate => {
        const baselineItem = savedByName.get(candidate.originalName);
        if (!baselineItem || claimedNames.has(candidate.originalName)) return true;
        claimedNames.add(candidate.originalName);
        return candidate.name.trim() !== baselineItem.name || normalizeType(candidate.type) !== normalizeType(baselineItem.type);
    });
}

export function buildSingleClassSave(items, baseline, itemId) {
    const item = findItem(items, itemId);
    const name = item.name.trim();
    if (!name) throw new Error('Enter a class name.');
    const classes = baseline.map(saved => ({ ...saved, originalName: saved.name }));
    const nextClass = { name, type: normalizeType(item.type) };

    if (item.originalName === undefined) {
        classes.push(nextClass);
    } else {
        const index = classes.findIndex(saved => saved.name === item.originalName);
        if (index < 0) throw new Error('This class changed or was removed. Reopen Edit Classes and try again.');
        classes[index] = { ...nextClass, originalName: item.originalName };
    }

    return {
        classes,
        expectedClasses: baseline.map(({ name: savedName, type }) => ({ name: savedName, type })),
    };
}

export function applySingleClassSave(items, savedClasses, itemId) {
    const item = findItem(items, itemId);
    const saved = savedClasses.find(candidate => candidate.name === item.name.trim());
    if (!saved) throw new Error('The saved class was not returned. Reopen Edit Classes to load the latest classes.');
    const nextItems = items.map(candidate => candidate.id === itemId
        ? { ...candidate, name: saved.name, type: saved.type, originalName: saved.name }
        : candidate);
    return { items: nextItems, hasDraftChanges: hasClassDraftChanges(nextItems, savedClasses) };
}
