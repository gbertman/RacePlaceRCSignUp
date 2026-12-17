import { useState, useEffect } from 'react';
import { Box, Container } from '@mantine/core';
import { BrowserRouter as Router, Routes, Route, Link, Navigate } from 'react-router-dom';
import { io } from 'socket.io-client';
import './App.css';
import AdminPage from './components/AdminPage';
import SheetImportPage from './components/SheetImportPage';
import UserManagementPage from './components/UserManagementPage';
import NotFoundPage from './components/NotFoundPage';
import RaceLineupsPage from './components/RaceLineupsPage';
import racePlaceLogo from './assets/race-place-rc-logo.svg';

function App() {
    const [classes, setClasses] = useState([]);
    const [trackTypes, setTrackTypes] = useState([]);
    const [registrations, setRegistrations] = useState({});
    const [registrationResetTimeZone, setRegistrationResetTimeZone] = useState(null);
    const fetchClasses = () => {
        fetch('/classes')
            .then(res => res.json())
            .then(data => setClasses(data));
    };

    const fetchRegistrations = () => {
        fetch('/registrations')
            .then(res => res.json())
            .then(data => setRegistrations(data));
    };

    const fetchTrackTypes = () => {
        fetch('/track')
            .then(res => res.json())
            .then(data => setTrackTypes(data));
    };

    useEffect(() => {
        fetchClasses();
        fetchTrackTypes();
        fetchRegistrations();
        fetch('/registration-settings')
            .then(res => {
                if (!res.ok) throw new Error('Unable to load registration reset settings');
                return res.json();
            })
            .then(data => setRegistrationResetTimeZone(data.resetTimeZone))
            .catch(error => console.error(error));
    }, []);

    useEffect(() => {
        const socket = io();

        socket.on('registrationsUpdated', () => {
            fetchRegistrations();
        });

        socket.on('classesUpdated', () => {
            fetchClasses();
            fetchTrackTypes();
        });

        return () => {
            socket.disconnect();
        };
    }, []);

    return (
        <Router>
            <Box component="header" className="app-navbar">
                <Container size="lg" className="app-navbar-inner">
                    <Link className="app-brand" to="/" aria-label="Race Place RC registration home">
                        <img src={racePlaceLogo} alt="Race Place RC" className="app-logo" />
                        <span className="app-brand-title">Race Registration</span>
                    </Link>
                </Container>
            </Box>
            <Container size="lg" py="xl">
                <Routes>
                    <Route path="/" element={<RaceLineupsPage />} />
                    <Route path="/lineups" element={<Navigate to="/" replace />} />
                    <Route
                        path="/admin"
                        element={
                            <AdminPage
                                classes={classes}
                                trackTypes={trackTypes}
                                registrations={registrations}
                                registrationResetTimeZone={registrationResetTimeZone}
                                onClassesSaved={fetchClasses}
                                onTracksSaved={fetchTrackTypes}
                                onRegistrationsChanged={fetchRegistrations}
                            />
                        }
                    />
                    <Route path="/admin/users" element={<UserManagementPage />} />
                    <Route
                        path="/admin/sheet-import"
                        element={
                            <SheetImportPage
                                classes={classes}
                                trackTypes={trackTypes}
                                onRegistrationsChanged={fetchRegistrations}
                            />
                        }
                    />
                    <Route path="*" element={<NotFoundPage />} />
                </Routes>
            </Container>
        </Router>
    );
}

export default App;
