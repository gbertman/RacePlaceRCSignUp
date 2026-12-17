import { useState } from 'react';
import { Alert, Box, Button, Checkbox, Fieldset, Group, Modal, Stack, Text } from '@mantine/core';

function RegistrationEditor({ registration, classes, onSave, onClose }) {
    const [selectedClasses, setSelectedClasses] = useState(() => [...new Set(registration.classes || [])]);
    const [isSaving, setIsSaving] = useState(false);
    const [error, setError] = useState('');
    const classesByTrack = new Map();
    const availableNames = new Set(classes.map(raceClass => raceClass.name));
    const previousClasses = [...new Set(registration.classes || [])].filter(name => !availableNames.has(name));

    classes.forEach(raceClass => {
        const track = raceClass.type || 'Other';
        if (!classesByTrack.has(track)) classesByTrack.set(track, []);
        classesByTrack.get(track).push(raceClass.name);
    });

    const save = async (event) => {
        event.preventDefault();
        if (isSaving) return;
        if (selectedClasses.length === 0) {
            setError('Select at least one race. To cancel the registration, use Delete on the driver’s card.');
            return;
        }

        setError('');
        setIsSaving(true);
        try {
            await onSave(selectedClasses);
            onClose();
        } catch (saveError) {
            setError(saveError.message || 'Unable to save registration. Please try again.');
        } finally {
            setIsSaving(false);
        }
    };

    return (
        <Modal
            opened
            onClose={onClose}
            title={`Edit races for ${registration.name}`}
            closeOnClickOutside={!isSaving}
            closeOnEscape={!isSaving}
            withCloseButton={!isSaving}
            size="lg"
            centered
        >
            <Box component="form" onSubmit={save}>
                <Stack>
                    <Text size="sm" c="dimmed">
                        Check the races this driver wants to enter and uncheck any they are leaving.
                    </Text>
                    {error ? <Alert color="red" role="alert">{error}</Alert> : null}
                    <Checkbox.Group value={selectedClasses} onChange={setSelectedClasses} label="Race classes">
                        <Stack gap="md" mt="xs">
                            {[...classesByTrack].map(([track, names]) => (
                                <Fieldset key={track} legend={track} disabled={isSaving}>
                                    <Stack gap="sm">
                                        {names.map(name => <Checkbox key={name} value={name} label={name} />)}
                                    </Stack>
                                </Fieldset>
                            ))}
                            {previousClasses.length > 0 ? (
                                <Fieldset legend="Previously selected classes" disabled={isSaving}>
                                    <Stack gap="sm">
                                        <Text size="sm" c="dimmed">
                                            These classes are no longer offered. You can keep or remove them.
                                        </Text>
                                        {previousClasses.map(name => <Checkbox key={name} value={name} label={name} />)}
                                    </Stack>
                                </Fieldset>
                            ) : null}
                        </Stack>
                    </Checkbox.Group>
                    <Text size="sm" c="dimmed">
                        Select at least one race. To cancel the registration, use Delete on the driver’s card.
                    </Text>
                    <Group justify="flex-end">
                        <Button variant="default" onClick={onClose} disabled={isSaving}>Cancel</Button>
                        <Button type="submit" loading={isSaving} disabled={selectedClasses.length === 0}>
                            Save Races
                        </Button>
                    </Group>
                </Stack>
            </Box>
        </Modal>
    );
}

export default RegistrationEditor;
