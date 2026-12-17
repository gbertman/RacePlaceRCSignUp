import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applySingleClassSave, buildSingleClassSave, hasClassDraftChanges, isClassDirty } from './classEditorDrafts.mjs';

const baseline = [
    { name: 'Stock', type: 'On Road' },
    { name: 'Mod', type: 'Off Road' },
    { name: 'Keep', type: 'Oval' },
];
const drafts = () => baseline.map((item, index) => ({ ...item, originalName: item.name, id: `saved:${index}` }));
const persisted = payload => payload.classes.map(({ name, type }) => ({ name, type }));

test('class lists are dirty only while edits, additions, or removals remain pending', () => {
    const items = drafts();
    assert.equal(hasClassDraftChanges([], []), false);
    assert.equal(hasClassDraftChanges(items, baseline), false);
    assert.equal(hasClassDraftChanges([...items].reverse(), baseline), false);
    items[0] = { ...items[0], name: 'Renamed Stock' };
    assert.equal(hasClassDraftChanges(items, baseline), true);
    items[0] = { ...items[0], name: ' Stock ' };
    assert.equal(hasClassDraftChanges(items, baseline), false);
    items.push({ id: 'new:0', name: 'Added', type: 'Oval' });
    assert.equal(hasClassDraftChanges(items, baseline), true);
    items.pop();
    assert.equal(hasClassDraftChanges(items, baseline), false);
    assert.equal(hasClassDraftChanges(items.slice(1), baseline), true);
});

test('saving one class leaves unrelated invalid edits, additions, and removals unsaved', () => {
    const items = drafts().filter(item => item.name !== 'Keep');
    items[0] = { ...items[0], name: '  Renamed Stock  ' };
    items[1] = { ...items[1], name: '' };
    items.push({ id: 'new:0', name: 'New Draft', type: 'Oval' });
    const originalItems = items.map(item => ({ ...item }));
    const payload = buildSingleClassSave(items, baseline, items[0].id);

    assert.deepEqual(payload, {
        classes: [
            { name: 'Renamed Stock', type: 'On Road', originalName: 'Stock' },
            { name: 'Mod', type: 'Off Road', originalName: 'Mod' },
            { name: 'Keep', type: 'Oval', originalName: 'Keep' },
        ],
        expectedClasses: baseline,
    });
    const applied = applySingleClassSave(items, persisted(payload), items[0].id);
    assert.deepEqual(applied.items[0], { ...items[0], name: 'Renamed Stock', originalName: 'Renamed Stock' });
    assert.equal(applied.items[1], items[1]);
    assert.equal(applied.items[2], items[2]);
    assert.equal(applied.hasDraftChanges, true);
    assert.deepEqual(items, originalItems);
    assert.deepEqual(baseline.map(item => item.name), ['Stock', 'Mod', 'Keep']);
});

test('saving a new class appends only that class and preserves other new drafts', () => {
    const items = drafts();
    items.push({ id: 'new:0', name: '  New Class  ', type: '' });
    items.push({ id: 'new:1', name: 'Other Draft', type: 'Oval' });
    const payload = buildSingleClassSave(items, baseline, 'new:0');
    assert.deepEqual(persisted(payload), [...baseline, { name: 'New Class', type: 'Other' }]);
    assert.equal(Object.hasOwn(payload.classes[3], 'originalName'), false);
    const applied = applySingleClassSave(items, persisted(payload), 'new:0');
    assert.deepEqual(applied.items[3], { id: 'new:0', name: 'New Class', type: 'Other', originalName: 'New Class' });
    assert.equal(applied.items[4], items[4]);
    assert.equal(applied.hasDraftChanges, true);
});

test('a pending removal stays dirty after a different class is saved', () => {
    const items = drafts().filter(item => item.name !== 'Keep');
    items[0] = { ...items[0], name: 'Renamed' };
    const payload = buildSingleClassSave(items, baseline, items[0].id);
    assert.equal(applySingleClassSave(items, persisted(payload), items[0].id).hasDraftChanges, true);
});

test('the editor is clean after its only change is saved, regardless of server ordering', () => {
    const items = drafts();
    items[0] = { ...items[0], name: '  Renamed  ' };
    const payload = buildSingleClassSave(items, baseline, items[0].id);
    const applied = applySingleClassSave(items, persisted(payload).reverse(), items[0].id);
    assert.equal(applied.hasDraftChanges, false);
    assert.equal(applied.items[0].id, items[0].id);
    assert.equal(isClassDirty(applied.items[0]), false);
    assert.equal(isClassDirty(items[0]), true);
    assert.equal(isClassDirty({ name: 'New' }), true);
    assert.equal(isClassDirty({ name: ' Stock ', originalName: 'Stock' }), false);
});

test('saving the only new draft also leaves the editor clean', () => {
    const items = [...drafts(), { id: 'new:0', name: 'Added', type: 'Oval' }];
    const payload = buildSingleClassSave(items, baseline, 'new:0');
    assert.equal(applySingleClassSave(items, persisted(payload), 'new:0').hasDraftChanges, false);
});

test('missing, stale, blank, and unreturned target classes fail before rebasing drafts', () => {
    assert.throws(() => buildSingleClassSave(drafts(), baseline, 'missing'), /no longer in the editor/);
    assert.throws(() => buildSingleClassSave(drafts(), [], 'saved:0'), /changed or was removed/);
    assert.throws(() => buildSingleClassSave([{ id: 'new:0', name: '  ' }], baseline, 'new:0'), /Enter a class name/);
    assert.throws(() => applySingleClassSave(drafts(), [], 'saved:0'), /not returned/);
});
