import { useState, useEffect, useRef } from 'react';
import { Alert, Button, Card, Group, NativeSelect, SimpleGrid, Stack, Text, TextInput, Title } from '@mantine/core';
import { applySingleClassSave, buildSingleClassSave, hasClassDraftChanges, isClassDirty } from './classEditorDrafts.mjs';

function editableClasses(classes, previousItems = []) {
    const previousIds = new Map(previousItems.map(item => [item.originalName, item.id]));
    return classes.map(item => ({
        ...item,
        originalName: item.name,
        id: previousIds.get(item.name) || `existing:${item.name}`,
    }));
}

function classSnapshot(classes) {
    return classes.map(({ name, type }) => ({ name, type }));
}

function ClassEditor({ classes, trackTypes, onSave, fetchAdmin, readError }) {
    const [items, setItems] = useState([]);
    const [baseline, setBaseline] = useState([]);
    const [newName, setNewName] = useState('');
    const [newType, setNewType] = useState('');
    const [isSaving, setIsSaving] = useState(false);
    const [savingItemId, setSavingItemId] = useState(null);
    const [feedbackItemId, setFeedbackItemId] = useState(null);
    const [error, setError] = useState('');
    const [success, setSuccess] = useState('');
    const inputRef = useRef(null);
    const nextItemId = useRef(0);
    const hasDraftChanges = useRef(false);

    useEffect(() => {
        if (!hasDraftChanges.current) {
            setItems(current => editableClasses(classes, current));
            setBaseline(classSnapshot(classes));
        }
    }, [classes]);

    useEffect(() => {
        if (trackTypes.length > 0 && !trackTypes.includes(newType)) {
            setNewType(trackTypes[0]);
        }
    }, [trackTypes, newType]);

    const add = () => {
        if (isSaving) return;
        setFeedbackItemId(null);
        setSuccess('');
        const trimmed = newName.trim();
        if (!trimmed) {
            setError('Enter a class name.');
            return;
        }
        if (items.some(item => item.name.trim().toLowerCase() === trimmed.toLowerCase())) {
            setError(`A class named "${trimmed}" already exists.`);
            return;
        }
        const nextItems = [...items, { name: trimmed, type: newType, id: `new:${nextItemId.current++}` }];
        hasDraftChanges.current = hasClassDraftChanges(nextItems, baseline);
        setItems(nextItems);
        setNewName('');
        setError('');
        setSuccess('');
        setFeedbackItemId(null);
        if (inputRef.current) {
            setTimeout(() => inputRef.current.focus(), 0);
        }
    };

    const remove = (id) => {
        const nextItems = items.filter(item => item.id !== id);
        hasDraftChanges.current = hasClassDraftChanges(nextItems, baseline);
        setItems(nextItems);
        setError('');
        setSuccess('');
        setFeedbackItemId(null);
    };

    const rename = (id, name) => {
        const nextItems = items.map(item => item.id === id ? { ...item, name } : item);
        hasDraftChanges.current = hasClassDraftChanges(nextItems, baseline);
        setItems(nextItems);
        setError('');
        setSuccess('');
        setFeedbackItemId(null);
    };

    const nameCounts = new Map();
    items.forEach(item => {
        const name = item.name.trim().toLowerCase();
        nameCounts.set(name, (nameCounts.get(name) || 0) + 1);
    });
    const nameError = item => {
        const name = item.name.trim().toLowerCase();
        if (!name) return 'Enter a class name.';
        return nameCounts.get(name) > 1 ? 'Class names must be unique.' : null;
    };
    const hasInvalidNames = items.some(item => nameError(item));
    const hasPendingChanges = hasClassDraftChanges(items, baseline);

    const save = async (itemId = null) => {
        if (isSaving) return;
        const item = itemId === null ? null : items.find(current => current.id === itemId);
        if (item ? nameError(item) || !isClassDirty(item) : hasInvalidNames || !hasPendingChanges) return;
        setIsSaving(true);
        setSavingItemId(itemId);
        setFeedbackItemId(itemId);
        setError('');
        setSuccess('');
        try {
            const payload = itemId !== null ? buildSingleClassSave(items, baseline, itemId) : {
                classes: items.map(({ name, type, originalName }) => ({
                    name: name.trim(),
                    type,
                    ...(originalName !== undefined ? { originalName } : {}),
                })),
                expectedClasses: baseline,
            };
            const response = await fetchAdmin('/classes', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
            });
            if (!response.ok) {
                throw new Error(await readError(response, `Unable to save classes: ${response.status}`));
            }
            const data = await response.json();
            if (itemId !== null) {
                const next = applySingleClassSave(items, data.classes, itemId);
                hasDraftChanges.current = next.hasDraftChanges;
                setItems(next.items);
                setSuccess(`"${item.name.trim()}" saved.`);
            } else {
                hasDraftChanges.current = false;
                setItems(editableClasses(data.classes));
                setSuccess('Classes saved.');
            }
            setBaseline(classSnapshot(data.classes));
            if (onSave) onSave();
        } catch (saveError) {
            setError(saveError.message || 'Unable to save classes. Please try again.');
        } finally {
            setIsSaving(false);
            setSavingItemId(null);
        }
    };
    const groupedItems = new Map();
    items.forEach(item => {
        const type = item.type || 'Other';
        if (!groupedItems.has(type)) groupedItems.set(type, []);
        groupedItems.get(type).push(item);
    });

    return (
        <Stack gap="lg">
            <Button color="green" onClick={() => save()} loading={isSaving && savingItemId === null} disabled={isSaving || hasInvalidNames || !hasPendingChanges} style={{ alignSelf: 'flex-start' }}>
                Save Classes
            </Button>
            {feedbackItemId === null && error ? <Alert color="red" role="alert">{error}</Alert> : null}
            {feedbackItemId === null && success ? <Alert color="green" role="status">{success}</Alert> : null}
            <Text size="sm" c="dimmed">
                Use Save beside a class to save just that class, or Save Classes above to save all changes. Registered racers keep their selections when a class is renamed.
            </Text>
            <Group align="end" grow wrap="wrap">
                <TextInput
                    id="new-class-name"
                    ref={inputRef}
                    label="Class"
                    placeholder="New class"
                    value={newName}
                    onChange={e => setNewName(e.currentTarget.value)}
                    onKeyDown={e => e.key === 'Enter' && add()}
                    disabled={isSaving}
                />
                <NativeSelect
                    id="new-class-track"
                    label="Track"
                    value={newType}
                    onChange={e => setNewType(e.currentTarget.value)}
                    data={trackTypes}
                    disabled={isSaving}
                />
                <Button onClick={add} disabled={isSaving}>Add</Button>
            </Group>
            <SimpleGrid cols={{ base: 1, md: 2, lg: 3 }}>
                {[...groupedItems].map(([type, group]) => (
                    <Stack key={type} gap="xs">
                        <Title order={3} size="h5">{type}</Title>
                        <Stack gap="xs">
                            {group.map(c => (
                                <Card key={c.id} withBorder padding="sm">
                                    <Stack gap="sm">
                                        <TextInput
                                            label="Class name"
                                            value={c.name}
                                            onChange={event => rename(c.id, event.currentTarget.value)}
                                            error={nameError(c)}
                                            disabled={isSaving}
                                            required
                                        />
                                        {feedbackItemId === c.id && error ? <Alert color="red" role="alert">{error}</Alert> : null}
                                        {feedbackItemId === c.id && success ? <Alert color="green" role="status">{success}</Alert> : null}
                                        <Group gap="xs" justify="flex-end">
                                            <Button
                                                size="xs"
                                                color="green"
                                                onClick={() => save(c.id)}
                                                loading={isSaving && savingItemId === c.id}
                                                disabled={isSaving || Boolean(nameError(c)) || !isClassDirty(c)}
                                                aria-label={`Save class ${c.name.trim() || c.originalName || 'name'}`}
                                            >
                                                Save
                                            </Button>
                                            <Button
                                                size="xs"
                                                color="red"
                                                variant="light"
                                                onClick={() => remove(c.id)}
                                                disabled={isSaving}
                                            >
                                                Remove
                                            </Button>
                                        </Group>
                                    </Stack>
                                </Card>
                            ))}
                        </Stack>
                    </Stack>
                ))}
            </SimpleGrid>
        </Stack>
    );
}

export default ClassEditor;
