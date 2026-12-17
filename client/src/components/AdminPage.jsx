import { useRef, useState, useEffect, useCallback } from 'react';
import {
    Badge,
    Box,
    Button,
    Card,
    Group,
    Modal,
    Paper,
    PasswordInput,
    SimpleGrid,
    Stack,
    Text,
    TextInput,
    Title,
    Tooltip,
    VisuallyHidden,
} from '@mantine/core';
import { Link } from 'react-router-dom';
import ClassEditor from './ClassEditor';
import RegistrationEditor from './RegistrationEditor';
import useAdminSession from '../hooks/useAdminSession';

function AdminPage({ classes, trackTypes, registrations, registrationResetTimeZone, onClassesSaved, onTracksSaved, onRegistrationsChanged }) {
    const [drivers, setDrivers] = useState([]);
    const [isDriverModalOpen, setDriverModalOpen] = useState(false);
    const [isClassModalOpen, setClassModalOpen] = useState(false);
    const [isTrackModalOpen, setTrackModalOpen] = useState(false);
    const [registrationToEdit, setRegistrationToEdit] = useState(null);
    const [isRegistrationModalOpen, setRegistrationModalOpen] = useState(false);
    const [newTrackName, setNewTrackName] = useState('');
    const [trackError, setTrackError] = useState('');
    const [isSavingTrack, setSavingTrack] = useState(false);
    const [newDriverFirst, setNewDriverFirst] = useState('');
    const [newDriverLast, setNewDriverLast] = useState('');
    const [newDriverNickname, setNewDriverNickname] = useState('');
    const [driverNicknameDrafts, setDriverNicknameDrafts] = useState({});
    const [username, setUsername] = useState('');
    const [password, setPassword] = useState('');
    const [isLoggingIn, setIsLoggingIn] = useState(false);
    const trackNames = trackTypes.map(track => track.name);
    const printableTrackNames = trackTypes
        .filter(track => classes.some(item => item.type === track.name))
        .map(track => track.name);
    const {
        fetchAdmin,
        isAdministrator,
        isAuthenticated,
        isCheckingAuth,
        login: loginAdmin,
        logout: logoutAdmin,
        readError,
    } = useAdminSession();

    const entries = Object.entries(registrations).map(([key, registration]) => ({
        key,
        ...registration,
    }));

    const registrantsByClass = new Map();
    entries.forEach(registration => {
        [...new Set(registration.classes || [])].forEach(name => {
            if (!registrantsByClass.has(name)) registrantsByClass.set(name, []);
            registrantsByClass.get(name).push(registration.name || registration.key);
        });
    });
    registrantsByClass.forEach(names => names.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' })));

    const classesByType = classes.reduce((groups, c) => {
        const type = c.type || 'Other';
        if (!groups[type]) groups[type] = [];
        groups[type].push(c);
        return groups;
    }, {});

    const formatRegistrationDate = (value) => {
        if (!value) return '—';
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) return '—';
        return date.toLocaleDateString();
    };

    const login = async (e) => {
        e.preventDefault();
        setIsLoggingIn(true);

        try {
            await loginAdmin(username, password);
            setPassword('');
        } catch (error) {
            window.alert(error.message);
        } finally {
            setIsLoggingIn(false);
        }
    };

    const logout = async () => {
        try {
            await logoutAdmin();
        } catch (error) {
            console.error('Unable to log out cleanly:', error);
        } finally {
            setDriverModalOpen(false);
            setClassModalOpen(false);
            setTrackModalOpen(false);
            setRegistrationToEdit(null);
            setRegistrationModalOpen(false);
            setDrivers([]);
        }
    };

    const downloadCsv = async (trackName) => {
        try {
            const path = `/download/${encodeURIComponent(trackName)}`;
            const response = await fetchAdmin(path);
            if (!response.ok) {
                throw new Error(await readError(response, `Download failed with status ${response.status}`));
            }

            const blob = await response.blob();
            const disposition = response.headers.get('Content-Disposition') || '';
            const filenameMatch = disposition.match(/filename="?([^"]+)"?/i);
            const filename = filenameMatch ? filenameMatch[1] : 'Race export.csv';
            const url = window.URL.createObjectURL(blob);
            const link = document.createElement('a');

            link.href = url;
            link.download = filename;
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
            window.URL.revokeObjectURL(url);
        } catch (error) {
            window.alert(`Unable to download CSV: ${error.message}`);
        }
    };

    const loadDrivers = useCallback(async () => {
        try {
            const response = await fetchAdmin('/drivers');
            if (!response.ok) {
                throw new Error(await readError(response, `Failed to load drivers: ${response.status}`));
            }
            const data = await response.json();
            const nextDrivers = Array.isArray(data) ? data : [];
            setDrivers(nextDrivers);
            setDriverNicknameDrafts(Object.fromEntries(nextDrivers.map(driver => [
                `${driver.firstName}\u0000${driver.lastName}`,
                driver.nickname || '',
            ])));
        } catch (error) {
            console.error('Unable to load drivers:', error);
            setDrivers([]);
        }
    }, [fetchAdmin, readError]);

    const addTrack = async (event) => {
        event.preventDefault();
        const name = newTrackName.trim();
        if (!name) {
            setTrackError('Enter a track name.');
            return;
        }
        if (trackNames.some(track => track.toLowerCase() === name.toLowerCase())) {
            setTrackError('A track with this name already exists.');
            return;
        }
        setTrackError('');
        setSavingTrack(true);
        try {
            const response = await fetchAdmin('/track', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ trackTypes: [...trackTypes, { name }] }),
            });
            if (!response.ok) {
                throw new Error(await readError(response, `Failed to add track: ${response.status}`));
            }
            if (onTracksSaved) onTracksSaved();
            setTrackModalOpen(false);
            setNewTrackName('');
        } catch (error) {
            setTrackError(error.message);
        } finally {
            setSavingTrack(false);
        }
    };

    useEffect(() => {
        if (isDriverModalOpen && isAuthenticated) {
            loadDrivers();
        }
    }, [isDriverModalOpen, isAuthenticated, loadDrivers]);

    const addDriver = async () => {
        if (!newDriverFirst.trim() || !newDriverLast.trim()) {
            window.alert('First and last name are required');
            return;
        }

        try {
            const response = await fetchAdmin('/drivers', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    firstName: newDriverFirst.trim(),
                    lastName: newDriverLast.trim(),
                    nickname: newDriverNickname.trim(),
                }),
            });
            if (!response.ok) {
                throw new Error(await readError(response, `Failed to add driver: ${response.status}`));
            }
            setNewDriverFirst('');
            setNewDriverLast('');
            setNewDriverNickname('');
            loadDrivers();
        } catch (error) {
            window.alert(`Unable to add driver: ${error.message}`);
        }
    };

    const saveDriverNickname = async (driver) => {
        const key = `${driver.firstName}\u0000${driver.lastName}`;
        try {
            const response = await fetchAdmin('/drivers', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    firstName: driver.firstName,
                    lastName: driver.lastName,
                    nickname: (driverNicknameDrafts[key] || '').trim(),
                }),
            });
            if (!response.ok) {
                throw new Error(await readError(response, `Failed to save nickname: ${response.status}`));
            }
            loadDrivers();
        } catch (error) {
            window.alert(`Unable to save nickname: ${error.message}`);
        }
    };

    const deleteDriver = async (firstName, lastName) => {
        if (!window.confirm(`Delete driver "${firstName} ${lastName}"?`)) return;

        try {
            const response = await fetchAdmin(
                `/drivers?firstName=${encodeURIComponent(firstName)}&lastName=${encodeURIComponent(lastName)}`,
                { method: 'DELETE' }
            );
            if (!response.ok) {
                throw new Error(await readError(response, `Failed to delete driver: ${response.status}`));
            }
            loadDrivers();
        } catch (error) {
            window.alert(`Unable to delete driver: ${error.message}`);
        }
    };

    const backupData = async () => {
        try {
            const response = await fetchAdmin('/backup');
            if (!response.ok) {
                throw new Error(await readError(response, `Backup failed with status ${response.status}`));
            }

            const blob = await response.blob();
            const disposition = response.headers.get('Content-Disposition') || '';
            const filenameMatch = disposition.match(/filename="?([^"]+)"?/i);
            const filename = filenameMatch ? filenameMatch[1] : 'raceplace-backup.json';
            const url = window.URL.createObjectURL(blob);
            const link = document.createElement('a');

            link.href = url;
            link.download = filename;
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
            window.URL.revokeObjectURL(url);
        } catch (error) {
            window.alert(`Unable to backup data: ${error.message}`);
        }
    };

    const restoreInputRef = useRef(null);

    const restoreData = async (file) => {
        if (!file) return;
        try {
            const text = await file.text();
            const json = JSON.parse(text);
            const response = await fetchAdmin('/restore', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(json),
            });
            if (!response.ok) {
                throw new Error(await readError(response, `Restore failed with status ${response.status}`));
            }
            if (onClassesSaved) onClassesSaved();
            if (onRegistrationsChanged) onRegistrationsChanged();
            window.alert('Restore completed successfully.');
        } catch (error) {
            window.alert(`Unable to restore data: ${error.message}`);
        }
    };

    const triggerRestore = () => {
        if (restoreInputRef.current) {
            restoreInputRef.current.value = null;
            restoreInputRef.current.click();
        }
    };

    const resetAll = () => {
        if (window.confirm('Clear all registrations? This cannot be undone.')) {
            fetchAdmin('/reset', { method: 'POST' }).then(async response => {
                if (!response.ok) {
                    throw new Error(await readError(response, `Reset failed with status ${response.status}`));
                }
                if (onRegistrationsChanged) onRegistrationsChanged();
            }).catch(error => {
                window.alert(`Unable to reset registrations: ${error.message}`);
            });
        }
    };

    const deleteRegistrant = async (name) => {
        if (!window.confirm(`Delete registration for ${name}? This cannot be undone.`)) {
            return;
        }

        try {
            const response = await fetchAdmin(`/registrations/${encodeURIComponent(name)}`, {
                method: 'DELETE',
            });

            if (!response.ok) {
                throw new Error(await readError(response, `Delete failed with status ${response.status}`));
            }

            if (onRegistrationsChanged) onRegistrationsChanged();
        } catch (error) {
            window.alert(`Unable to delete registrant: ${error.message}`);
        }
    };

    const saveRegistration = async (registrationData) => {
        const path = registrationToEdit
            ? `/registrations/${encodeURIComponent(registrationToEdit.key)}`
            : '/registrations';
        const response = await fetchAdmin(path, {
            method: registrationToEdit ? 'PUT' : 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(registrationData),
        });
        if (!response.ok) {
            throw new Error(await readError(response, `Unable to save registration: ${response.status}`));
        }
        if (onRegistrationsChanged) onRegistrationsChanged();
    };

    const printScanSheet = () => {
        const trackPages = trackTypes
            .map(track => ({
                trackName: track.name,
                raceClasses: classes.filter(item => item.type === track.name),
            }))
            .filter(track => track.raceClasses.length > 0);

        if (trackPages.length === 0) {
            window.alert('Add at least one race class to a track before printing a scan sheet.');
            return;
        }

        const win = window.open('', '_blank');
        if (!win) {
            window.alert('Allow pop-ups to print the scan-friendly registration sheet.');
            return;
        }

        const document = win.document;
        document.title = 'RacePlaceRC Scan Registration Sheet';

        const style = document.createElement('style');
        style.textContent = `
            @page { size: letter landscape; margin: 0.35in; }
            * { box-sizing: border-box; }
            body { margin: 0; color: #000; font-family: Arial, sans-serif; }
            .sheet { position: relative; width: 100%; min-height: 7.65in; break-after: page; page-break-after: always; }
            .sheet:last-child { break-after: auto; page-break-after: auto; }
            .marker { position: absolute; width: 0.18in; height: 0.18in; background: #000; }
            .marker-tl { top: 0; left: 0; }
            .marker-tr { top: 0; right: 0; }
            .marker-bl { bottom: 0; left: 0; }
            .marker-br { right: 0; bottom: 0; }
            h1 { margin: 0; text-align: center; font-size: 20pt; }
            .metadata { display: flex; justify-content: space-between; margin: 0.08in 0 0.1in; font-size: 9pt; }
            .instructions { margin: 0 0 0.1in; padding: 0.07in; border: 2px solid #000; font-size: 9pt; font-weight: 700; text-align: center; }
            table { width: 100%; border-collapse: collapse; table-layout: fixed; }
            th, td { border: 2px solid #000; padding: 0.03in; }
            .signup { font-size: 8pt; }
            .many-classes .signup { font-size: 7pt; }
            .signup thead { display: table-header-group; }
            .signup th { height: 0.58in; overflow-wrap: anywhere; text-align: center; vertical-align: middle; }
            .signup td { height: 0.27in; }
            .row-number { width: 0.32in; text-align: center; font-weight: 700; }
            .driver-name { width: 2.55in; text-align: left !important; font-size: 9pt; }
            .many-classes .driver-name { width: 2.15in; }
            .race-column { text-align: center; }
            .mark-box { display: inline-block; width: 0.16in; height: 0.16in; border: 1.5px solid #000; vertical-align: middle; }
            .footer { margin-top: 0.06in; font-size: 7pt; text-align: center; }
        `;
        document.head.appendChild(style);

        trackPages.forEach(({ trackName, raceClasses }) => {
            const sheet = document.createElement('main');
            sheet.className = `sheet${raceClasses.length > 10 ? ' many-classes' : ''}`;

            ['tl', 'tr', 'bl', 'br'].forEach(position => {
                const marker = document.createElement('span');
                marker.className = `marker marker-${position}`;
                marker.setAttribute('aria-hidden', 'true');
                sheet.appendChild(marker);
            });

            const heading = document.createElement('h1');
            heading.textContent = `RacePlaceRC ${trackName} Registration Sheet`;
            sheet.appendChild(heading);

            const metadata = document.createElement('div');
            metadata.className = 'metadata';
            const date = document.createElement('span');
            date.textContent = `Race date: ${new Date().toLocaleDateString()}`;
            const template = document.createElement('span');
            template.textContent = `Scan template: RP-RC-1 | Track: ${trackName}`;
            metadata.append(date, template);
            sheet.appendChild(metadata);

            const instructions = document.createElement('p');
            instructions.className = 'instructions';
            instructions.textContent = 'PRINT ONE RACER NAME PER ROW. Write clearly inside the name box and make a large X inside every selected race box.';
            sheet.appendChild(instructions);

            const signupTable = document.createElement('table');
            signupTable.className = 'signup';
            const signupHead = document.createElement('thead');
            const headerRow = document.createElement('tr');
            const numberHeader = document.createElement('th');
            numberHeader.className = 'row-number';
            numberHeader.textContent = '#';
            const nameHeader = document.createElement('th');
            nameHeader.className = 'driver-name';
            nameHeader.textContent = 'Racer Name (First Last or Last First)';
            headerRow.append(numberHeader, nameHeader);
            raceClasses.forEach((raceClass) => {
                const classHeader = document.createElement('th');
                classHeader.className = 'race-column';
                classHeader.textContent = raceClass.name;
                headerRow.appendChild(classHeader);
            });
            signupHead.appendChild(headerRow);
            signupTable.appendChild(signupHead);

            const signupBody = document.createElement('tbody');
            for (let rowNumber = 1; rowNumber <= 20; rowNumber += 1) {
                const row = document.createElement('tr');
                const numberCell = document.createElement('td');
                numberCell.className = 'row-number';
                numberCell.textContent = rowNumber;
                const nameCell = document.createElement('td');
                nameCell.className = 'driver-name';
                row.append(numberCell, nameCell);

                raceClasses.forEach(() => {
                    const raceCell = document.createElement('td');
                    raceCell.className = 'race-column';
                    const markBox = document.createElement('span');
                    markBox.className = 'mark-box';
                    markBox.setAttribute('aria-hidden', 'true');
                    raceCell.appendChild(markBox);
                    row.appendChild(raceCell);
                });
                signupBody.appendChild(row);
            }
            signupTable.appendChild(signupBody);
            sheet.appendChild(signupTable);

            const footer = document.createElement('div');
            footer.className = 'footer';
            footer.textContent = `RP-RC-1 | Track=${trackName} | Classes: ${raceClasses.map(raceClass => raceClass.name).join(' | ')}`;
            sheet.appendChild(footer);

            document.body.appendChild(sheet);
        });
        document.close();
        win.focus();
        win.setTimeout(() => win.print(), 100);
    };

    if (isCheckingAuth) {
        return <Text c="dimmed">Checking admin login...</Text>;
    }

    if (!isAuthenticated) {
        return (
            <Box maw={520} mx="auto">
                <Stack>
                    <Group justify="space-between">
                        <Title order={1} size="h4">Admin Login</Title>
                        <Button component={Link} to="/" variant="light">Race Lineups</Button>
                    </Group>
                    <Paper withBorder shadow="sm" p="lg">
                        <Stack>
                            <Text c="dimmed">
                                Sign in to access admin tools.
                            </Text>
                            <Box component="form" onSubmit={login}>
                              <Stack>
                                    <TextInput
                                        id="admin-username"
                                        label="Username"
                                        value={username}
                                        onChange={e => setUsername(e.currentTarget.value)}
                                        autoComplete="username"
                                    />
                                    <PasswordInput
                                        id="admin-password"
                                        label="Password"
                                        value={password}
                                        onChange={e => setPassword(e.currentTarget.value)}
                                        autoComplete="current-password"
                                    />
                                <Button type="submit" loading={isLoggingIn} style={{ alignSelf: 'flex-start' }}>
                                    {isLoggingIn ? 'Signing In...' : 'Sign In'}
                                </Button>
                              </Stack>
                            </Box>
                        </Stack>
                    </Paper>
                </Stack>
            </Box>
        );
    }

    return (
        <Stack gap="xl">
            <Group justify="space-between" align="center">
                <Title order={1} size="h4">Admin</Title>
                <Group>
                    <Button component={Link} to="/" variant="light">Race Lineups</Button>
                    {isAdministrator ? (
                        <Button component={Link} to="/admin/users" variant="light">
                            User Management
                        </Button>
                    ) : null}
                    <Button variant="light" onClick={() => setDriverModalOpen(true)}>
                        Driver List
                    </Button>
                    <Button variant="light" onClick={() => setClassModalOpen(true)}>
                        Edit Classes
                    </Button>
                    <Button variant="light" onClick={() => {
                        setTrackError('');
                        setTrackModalOpen(true);
                    }}>
                        Add Track
                    </Button>
                    <Button color="red" variant="light" onClick={logout}>
                        Log Out
                    </Button>
                </Group>
            </Group>
            <Stack gap="md">
                <Group>
                    <Button component={Link} to="/admin/sheet-import">
                        Scan Registration Sheet
                    </Button>
                    <Button
                        color="green"
                        variant="light"
                        onClick={printScanSheet}
                        disabled={printableTrackNames.length === 0}
                    >
                        Print Scan Friendly Sheets
                    </Button>
                    <Button color="red" onClick={resetAll}>
                        Reset Registrations
                    </Button>
                </Group>
                {registrationResetTimeZone ? (
                    <Text size="sm" c="dimmed">
                        Registrations automatically reset at midnight ({registrationResetTimeZone}).
                    </Text>
                ) : null}
                <Stack gap="sm">
                    <Title order={2} size="h5">Download Race Registrations</Title>
                    <Group>
                    {trackNames.map(trackName => (
                        <Button
                            key={trackName}
                            color="violet"
                            variant="filled"
                            onClick={() => downloadCsv(trackName)}
                        >
                            {trackName} CSV
                        </Button>
                    ))}
                    </Group>
                </Stack>
                <VisuallyHidden>
                  <input
                    ref={restoreInputRef}
                    type="file"
                    accept="application/json"
                    style={{ display: 'none' }}
                    onChange={e => {
                        const file = e.target.files && e.target.files[0];
                        if (file) restoreData(file);
                    }}
                  />
                </VisuallyHidden>
            </Stack>
            <Stack gap="sm">
                <Group gap="sm">
                    <Title order={2} size="h5">Class Counts</Title>
                    <Badge color="blue" variant="light">
                        {entries.length} total {entries.length === 1 ? 'registration' : 'registrations'}
                    </Badge>
                </Group>
                {classes.length === 0 ? (
                    <Text c="dimmed">No classes configured.</Text>
                ) : (
                    <SimpleGrid cols={{ base: 1, sm: 2, lg: 3 }}>
                        {Object.entries(classesByType).map(([type, group]) => (
                            <Card key={type} withBorder>
                                    <Group justify="space-between" mb="xs">
                                        <Text fw={700}>{type}</Text>
                                        <Badge color="blue" variant="light">
                                            Registrations: {group.reduce((total, c) => total + (registrantsByClass.get(c.name)?.length || 0), 0)}
                                        </Badge>
                                    </Group>
                                    <Stack gap={6}>
                                        {group.map(c => {
                                            const names = registrantsByClass.get(c.name) || [];
                                            return (
                                                <Group key={c.name} justify="space-between">
                                                    <Text>{c.name}</Text>
                                                    <Tooltip
                                                        label={
                                                            <Stack gap={4} style={{ overflowWrap: 'anywhere' }}>
                                                                <Text fw={600} size="sm">{c.name}</Text>
                                                                {names.length > 0 ? (
                                                                    <Box component="ul" m={0} pl="md" mah="min(60vh, 24rem)" style={{ overflowY: 'auto' }}>
                                                                        {names.map(name => <li key={name}>{name}</li>)}
                                                                    </Box>
                                                                ) : <Text size="sm">No registrations yet.</Text>}
                                                            </Stack>
                                                        }
                                                        withArrow
                                                        multiline
                                                        interactive
                                                        w={280}
                                                        maw="calc(100vw - 24px)"
                                                        events={{ hover: true, focus: true, touch: true }}
                                                        openDelay={150}
                                                        closeDelay={100}
                                                    >
                                                        <Badge
                                                            component="button"
                                                            type="button"
                                                            color="gray"
                                                            className="class-registration-count"
                                                            aria-label={`${names.length} ${names.length === 1 ? 'registration' : 'registrations'} for ${c.name}. Show registered drivers.`}
                                                        >
                                                            {names.length}
                                                        </Badge>
                                                    </Tooltip>
                                                </Group>
                                            );
                                        })}
                                    </Stack>
                            </Card>
                        ))}
                    </SimpleGrid>
                )}
            </Stack>
            <Stack gap="sm">
                <Group justify="space-between">
                    <Title order={2} size="h5">Current Registrants</Title>
                    <Button onClick={() => {
                        setRegistrationToEdit(null);
                        setRegistrationModalOpen(true);
                    }}>
                        Add Registration
                    </Button>
                </Group>
                {entries.length === 0 ? (
                    <Text c="dimmed">No registrations yet.</Text>
                ) : (
                    <div className="registered-racers-grid">
                        {entries.map((r) => (
                            <Card key={r.key} withBorder padding="md" className="registered-racer">
                              <Stack gap="sm" h="100%">
                                <div style={{ flex: 1 }}>
                                    <Text fw={600}>{r.name}</Text>
                                    <ul className="registered-racer-classes">
                                        {(r.classes || []).map(name => <li key={name}>{name}</li>)}
                                    </ul>
                                    <Text c="dimmed" size="sm" mt="sm">
                                        Registered: {formatRegistrationDate(r.registeredAt)}
                                    </Text>
                                </div>
                                <Group gap="xs">
                                    <Button
                                        variant="light"
                                        size="xs"
                                        onClick={() => {
                                            setRegistrationToEdit(r);
                                            setRegistrationModalOpen(true);
                                        }}
                                        aria-label={`Edit races for ${r.name}`}
                                    >
                                        Edit
                                    </Button>
                                    <Button
                                        color="red"
                                        variant="light"
                                        size="xs"
                                        onClick={() => deleteRegistrant(r.key)}
                                    >
                                        Delete
                                    </Button>
                                </Group>
                              </Stack>
                            </Card>
                        ))}
                    </div>
                )}
            </Stack>
            {isRegistrationModalOpen ? (
                <RegistrationEditor
                    key={registrationToEdit?.key || 'new-registration'}
                    registration={registrationToEdit}
                    classes={classes}
                    onSave={saveRegistration}
                    onClose={() => {
                        setRegistrationModalOpen(false);
                        setRegistrationToEdit(null);
                    }}
                />
            ) : null}
            <Modal opened={isClassModalOpen} onClose={() => setClassModalOpen(false)} title="Edit Classes" size="xl" centered>
                <ClassEditor
                    classes={classes}
                    trackTypes={trackNames}
                    fetchAdmin={fetchAdmin}
                    readError={readError}
                    onSave={() => {
                        if (onClassesSaved) onClassesSaved();
                        if (onRegistrationsChanged) onRegistrationsChanged();
                    }}
                />
            </Modal>
            <Modal
                opened={isTrackModalOpen}
                onClose={() => setTrackModalOpen(false)}
                title="Add Track"
                closeOnClickOutside={!isSavingTrack}
                closeOnEscape={!isSavingTrack}
                withCloseButton={!isSavingTrack}
                centered
            >
                <Box component="form" onSubmit={addTrack}>
                    <Stack>
                        <TextInput
                            data-autofocus
                            label="Track name"
                            value={newTrackName}
                            onChange={event => setNewTrackName(event.currentTarget.value)}
                            error={trackError}
                            disabled={isSavingTrack}
                            required
                        />
                        <Text size="sm" c="dimmed">After adding the track, use Edit Classes to add its race classes.</Text>
                        <Group justify="flex-end">
                            <Button variant="default" onClick={() => setTrackModalOpen(false)} disabled={isSavingTrack}>Cancel</Button>
                            <Button type="submit" loading={isSavingTrack}>Add Track</Button>
                        </Group>
                    </Stack>
                </Box>
            </Modal>
            <Stack gap="sm">
                <Title order={2} size="h4">Maintenance</Title>
                <Group>
                <Button color="gray" onClick={backupData}>
                    Backup
                </Button>
                <Button color="gray" onClick={triggerRestore}>
                    Restore
                </Button>
                </Group>
            </Stack>

            <Modal opened={isDriverModalOpen} onClose={() => setDriverModalOpen(false)} title="Driver List" centered>
                            <Stack>
                                    <TextInput
                                        data-autofocus
                                        label="First Name"
                                        value={newDriverFirst}
                                        onChange={e => setNewDriverFirst(e.currentTarget.value)}
                                    />
                                    <TextInput
                                        label="Last Name"
                                        value={newDriverLast}
                                        onChange={e => setNewDriverLast(e.currentTarget.value)}
                                    />
                                    <TextInput
                                        label="Nickname"
                                        description="Optional; stored separately and included in name searches."
                                        value={newDriverNickname}
                                        onChange={e => setNewDriverNickname(e.currentTarget.value)}
                                    />
                                <Button onClick={addDriver} style={{ alignSelf: 'flex-start' }}>
                                    Add Driver
                                </Button>
                                <Stack gap="xs">
                                    <Title order={3} size="h6">Existing Drivers</Title>
                                    {drivers.length === 0 ? (
                                        <Text c="dimmed">No drivers yet.</Text>
                                    ) : (
                                        <Stack gap="xs">
                                            {drivers.map((d, idx) => (
                                                <Card key={`${d.lastName}-${idx}`} withBorder padding="xs">
                                                  <Stack gap="xs">
                                                    <Text fw={600}>{d.firstName} {d.lastName}</Text>
                                                    <Group align="end" wrap="wrap">
                                                        <TextInput
                                                            label="Nickname"
                                                            value={driverNicknameDrafts[`${d.firstName}\u0000${d.lastName}`] ?? d.nickname ?? ''}
                                                            onChange={event => {
                                                                const key = `${d.firstName}\u0000${d.lastName}`;
                                                                setDriverNicknameDrafts(current => ({
                                                                    ...current,
                                                                    [key]: event.currentTarget.value,
                                                                }));
                                                            }}
                                                            style={{ flex: 1 }}
                                                        />
                                                        <Button size="xs" onClick={() => saveDriverNickname(d)}>
                                                            Save
                                                        </Button>
                                                        <Button
                                                            size="xs"
                                                            color="red"
                                                            variant="light"
                                                            onClick={() => deleteDriver(d.firstName, d.lastName)}
                                                        >
                                                            Delete
                                                        </Button>
                                                    </Group>
                                                  </Stack>
                                                </Card>
                                            ))}
                                        </Stack>
                                    )}
                                </Stack>
                                <Button variant="default" onClick={() => setDriverModalOpen(false)} style={{ alignSelf: 'flex-end' }}>
                                    Close
                                </Button>
                            </Stack>
            </Modal>
        </Stack>
    );
}

export default AdminPage;
