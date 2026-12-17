import { useState } from 'react';
import { Alert, Box, Button, Checkbox, Fieldset, Group, Modal, Stack, Text, TextInput } from '@mantine/core';
import DriverLookup from './DriverLookup';

function RegistrationEditor({ registration, classes, onSave, onClose }) {
    const isEditing = Boolean(registration);
    const [selectedClasses, setSelectedClasses] = useState(() => [...new Set(registration?.classes || [])]);
    const [driverQuery, setDriverQuery] = useState('');
    const [firstName, setFirstName] = useState('');
    const [lastName, setLastName] = useState('');
    const [isSaving, setIsSaving] = useState(false);
    const [error, setError] = useState('');
    const classesByTrack = new Map();
    const availableNames = new Set(classes.map(raceClass => raceClass.name));
    const previousClasses = [...new Set(registration?.classes || [])].filter(name => !availableNames.has(name));

    classes.forEach(raceClass => {
        const track = raceClass.type || 'Other';
        if (!classesByTrack.has(track)) classesByTrack.set(track, []);
        classesByTrack.get(track).push(raceClass.name);
    });

    const save = async (event) => {
        event.preventDefault();
        if (isSaving) return;
        const normalizedFirstName = firstName.trim().replace(/\s+/g, ' ');
        const normalizedLastName = lastName.trim().replace(/\s+/g, ' ');
        if (!isEditing && (!normalizedFirstName || !normalizedLastName)) {
            setError('Enter the driver’s first and last name.');
            return;
        }
        if (selectedClasses.length === 0) {
            setError('Select at least one race.');
            return;
        }

        setError('');
        setIsSaving(true);
        try {
            await onSave(isEditing ? { classes: selectedClasses } : {
                firstName: normalizedFirstName,
                lastName: normalizedLastName,
                classes: selectedClasses,
            });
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
            title={isEditing ? `Edit races for ${registration.name}` : 'Add Registration'}
            closeOnClickOutside={!isSaving}
            closeOnEscape={!isSaving}
            withCloseButton={!isSaving}
            size="lg"
            centered
        >
            <Box component="form" onSubmit={save}>
                <Stack>
                    {!isEditing ? (
                        <Fieldset legend="Driver" disabled={isSaving}>
                            <Stack gap="sm">
                                <DriverLookup
                                    label="Find an existing driver (optional)"
                                    description="Select a saved driver to fill in their name, or enter a new driver below."
                                    value={driverQuery}
                                    onChange={setDriverQuery}
                                    onSelect={driver => {
                                        setDriverQuery(`${driver.firstName} ${driver.lastName}`);
                                        setFirstName(driver.firstName);
                                        setLastName(driver.lastName);
                                    }}
                                />
                                <Group grow align="start">
                                    <TextInput
                                        label="First name"
                                        value={firstName}
                                        onChange={event => setFirstName(event.currentTarget.value)}
                                        autoComplete="given-name"
                                        maxLength={80}
                                        required
                                    />
                                    <TextInput
                                        label="Last name"
                                        value={lastName}
                                        onChange={event => setLastName(event.currentTarget.value)}
                                        autoComplete="family-name"
                                        maxLength={80}
                                        required
                                    />
                                </Group>
                                <Text size="sm" c="dimmed">New drivers are also saved to the driver list.</Text>
                            </Stack>
                        </Fieldset>
                    ) : null}
                    <Text size="sm" c="dimmed">
                        {isEditing
                            ? 'Check the races this driver wants to enter and uncheck any they are leaving.'
                            : 'Select the races this driver wants to enter.'}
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
                    {classes.length === 0 && !isEditing ? (
                        <Alert color="yellow">Add race classes in Edit Classes before creating a registration.</Alert>
                    ) : (
                        <Text size="sm" c="dimmed">
                            {isEditing
                                ? 'Select at least one race. To cancel the registration, use Delete on the driver’s card.'
                                : 'Select at least one race. You can change the selections later with Edit.'}
                        </Text>
                    )}
                    <Group justify="flex-end">
                        <Button variant="default" onClick={onClose} disabled={isSaving}>Cancel</Button>
                        <Button type="submit" loading={isSaving} disabled={selectedClasses.length === 0}>
                            {isEditing ? 'Save Races' : 'Add Registration'}
                        </Button>
                    </Group>
                </Stack>
            </Box>
        </Modal>
    );
}

export default RegistrationEditor;
