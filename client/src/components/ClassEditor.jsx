import { useState, useEffect, useRef } from 'react';
import { Alert, Button, Card, Group, NativeSelect, SimpleGrid, Stack, Text, TextInput, Title } from '@mantine/core';

function editableClasses(classes) {
    return classes.map(item => ({ ...item, originalName: item.name, id: `existing:${item.name}` }));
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
    const [error, setError] = useState('');
    const [success, setSuccess] = useState('');
    const inputRef = useRef(null);
    const nextItemId = useRef(0);
    const hasDraftChanges = useRef(false);

    useEffect(() => {
        if (!hasDraftChanges.current) {
            setItems(editableClasses(classes));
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
        const trimmed = newName.trim();
        if (!trimmed) {
            setError('Enter a class name.');
            return;
        }
        if (items.some(item => item.name.trim().toLowerCase() === trimmed.toLowerCase())) {
            setError(`A class named "${trimmed}" already exists.`);
            return;
        }
        hasDraftChanges.current = true;
        setItems([...items, { name: trimmed, type: newType, id: `new:${nextItemId.current++}` }]);
        setNewName('');
        setError('');
        setSuccess('');
        if (inputRef.current) {
            setTimeout(() => inputRef.current.focus(), 0);
        }
    };

    const remove = (id) => {
        hasDraftChanges.current = true;
        setItems(items.filter(item => item.id !== id));
        setError('');
        setSuccess('');
    };

    const rename = (id, name) => {
        hasDraftChanges.current = true;
        setItems(current => current.map(item => item.id === id ? { ...item, name } : item));
        setError('');
        setSuccess('');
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

    const save = async () => {
        if (isSaving || hasInvalidNames) return;
        const payload = {
            classes: items.map(({ name, type, originalName }) => ({
                name: name.trim(),
                type,
                ...(originalName !== undefined ? { originalName } : {}),
            })),
            expectedClasses: baseline,
        };
        setIsSaving(true);
        setError('');
        setSuccess('');
        try {
            const response = await fetchAdmin('/classes', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
            });
            if (!response.ok) {
                throw new Error(await readError(response, `Unable to save classes: ${response.status}`));
            }
            const data = await response.json();
            hasDraftChanges.current = false;
            setItems(editableClasses(data.classes));
            setBaseline(classSnapshot(data.classes));
            setSuccess('Classes saved.');
            if (onSave) onSave();
        } catch (saveError) {
            setError(saveError.message || 'Unable to save classes. Please try again.');
        } finally {
            setIsSaving(false);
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
            <Text size="sm" c="dimmed">
                Edit class names below, then select Save Classes. Registered racers keep their selections when a class is renamed.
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
                                        <Button
                                            size="xs"
                                            color="red"
                                            variant="light"
                                            onClick={() => remove(c.id)}
                                            disabled={isSaving}
                                            style={{ alignSelf: 'flex-end' }}
                                        >
                                            Remove
                                        </Button>
                                    </Stack>
                                </Card>
                            ))}
                        </Stack>
                    </Stack>
                ))}
            </SimpleGrid>
            {error ? <Alert color="red" role="alert">{error}</Alert> : null}
            {success ? <Alert color="green" role="status">{success}</Alert> : null}
            <Button color="green" onClick={save} loading={isSaving} disabled={hasInvalidNames} style={{ alignSelf: 'flex-start' }}>
                Save Classes
            </Button>
        </Stack>
    );
}

export default ClassEditor;
