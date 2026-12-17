const express = require('express');
const http = require('http');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const fs = require('fs');
const multer = require('multer');
const OpenAI = require('openai');
const path = require('path');
const Database = require('better-sqlite3');
const { Server } = require('socket.io');
const { getRaceLineups } = require('./raceLineups');
const { createDailyRegistrationReset } = require('./dailyRegistrationReset');

const app = express();
const server = http.createServer(app);
const isProduction = process.env.NODE_ENV === 'production';
const io = new Server(server, {
    cors: {
        origin: '*',
    },
});
app.use(cors());
app.use(express.json());

app.get('/api/race-lineups/:track', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        res.json(await getRaceLineups(req.params.track));
    } catch (error) {
        res.status(error.status || 502).json({ error: 'Unable to load race lineups. Please try again.' });
    }
});

const DATA_DIR = path.join(__dirname, 'data');
const DATA_MIGRATIONS_DIR = path.join(__dirname, 'migrations');
const INITIAL_ADMIN_USERNAME = (process.env.INITIAL_ADMIN_USERNAME || 'admin').trim();
const INITIAL_ADMIN_PASSWORD = process.env.INITIAL_ADMIN_PASSWORD || 'admin';
const BCRYPT_SALT_ROUNDS = 10;
const ADMIN_COOKIE_NAME = 'raceplace_admin_session';
const adminSessions = new Map();
const sheetUpload = multer({
    storage: multer.memoryStorage(),
    limits: {
        fileSize: 10 * 1024 * 1024,
        files: 1,
    },
    fileFilter: (req, file, callback) => {
        const allowedTypes = new Set(['image/jpeg', 'image/png', 'image/webp']);
        callback(allowedTypes.has(file.mimetype) ? null : new Error('Upload a JPEG, PNG, or WebP image'), allowedTypes.has(file.mimetype));
    },
});

if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR);
}

const DB_FILE = process.env.SQLITE_DB_FILE || path.join(DATA_DIR, 'raceplace.sqlite');
const db = new Database(DB_FILE);

function initializeDatabase() {
    db.pragma('journal_mode = WAL');
    db.exec(`
        CREATE TABLE IF NOT EXISTS users (
            username TEXT PRIMARY KEY COLLATE NOCASE,
            password TEXT NOT NULL,
            role TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS classes (
            name TEXT PRIMARY KEY,
            type TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS track (
            name TEXT PRIMARY KEY,
            enabled INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS drivers (
            firstName TEXT NOT NULL COLLATE NOCASE,
            lastName TEXT NOT NULL COLLATE NOCASE,
            nickname TEXT NOT NULL DEFAULT '',
            PRIMARY KEY (firstName, lastName)
        );
        CREATE TABLE IF NOT EXISTS registrations (
            name TEXT PRIMARY KEY,
            firstName TEXT NOT NULL,
            lastName TEXT NOT NULL,
            registeredAt TEXT NOT NULL,
            classes TEXT NOT NULL
        );
    `);
    ensureDriverNicknameColumn(db);
    if (process.env.SKIP_BUNDLED_DATA_MIGRATIONS !== 'true') {
        applyBundledDataMigrations(db);
    }
    ensureInitialAdmin();
}

function ensureDriverNicknameColumn(database) {
    const driverColumns = database.prepare('PRAGMA table_info(drivers)').all();
    if (!driverColumns.some(column => column.name === 'nickname')) {
        database.exec("ALTER TABLE drivers ADD COLUMN nickname TEXT NOT NULL DEFAULT ''");
    }
}

function applyDataMigration(database, migration) {
    database.exec(`
        CREATE TABLE IF NOT EXISTS data_migrations (
            id TEXT PRIMARY KEY,
            appliedAt TEXT NOT NULL
        )
    `);

    const migrationId = (migration?.id || '').trim();
    if (!migrationId) {
        throw new Error('Data migration is missing an id');
    }
    if (database.prepare('SELECT 1 FROM data_migrations WHERE id = ?').get(migrationId)) {
        return false;
    }

    const classAliases = migration.classAliases || {};
    const classes = Array.isArray(migration.classes) ? migration.classes : [];
    const drivers = Array.isArray(migration.drivers) ? migration.drivers : [];
    const trackTypes = Array.isArray(migration.trackTypes) ? migration.trackTypes : [];
    const desiredClassNames = new Set(classes.map(item => item.name));

    const apply = database.transaction(() => {
        if (classes.length) {
            const registrationRows = database.prepare('SELECT name, classes FROM registrations').all();
            const updateRegistration = database.prepare('UPDATE registrations SET classes = ? WHERE name = ?');
            for (const row of registrationRows) {
                const existingClasses = JSON.parse(row.classes || '[]');
                const updatedClasses = [...new Set(existingClasses
                    .map(className => classAliases[className] || className)
                    .filter(className => desiredClassNames.has(className)))];
                updateRegistration.run(JSON.stringify(updatedClasses), row.name);
            }

            database.prepare('DELETE FROM classes').run();
            const insertClass = database.prepare('INSERT INTO classes (name, type) VALUES (?, ?)');
            for (const raceClass of classes) {
                insertClass.run(raceClass.name, normalizeTrackType(raceClass.type));
            }
        }

        if (drivers.length) {
            database.prepare('DELETE FROM drivers').run();
            const insertDriver = database.prepare(
                'INSERT INTO drivers (firstName, lastName, nickname) VALUES (?, ?, ?)'
            );
            for (const driver of drivers) {
                insertDriver.run(driver.firstName, driver.lastName, driver.nickname || '');
            }
        }

        if (trackTypes.length) {
            database.prepare('DELETE FROM track').run();
            const insertTrack = database.prepare('INSERT INTO track (name, enabled) VALUES (?, ?)');
            for (const track of trackTypes) {
                insertTrack.run(normalizeTrackType(track.name), track.enabled === false ? 0 : 1);
            }
        }

        database.prepare('INSERT INTO data_migrations (id, appliedAt) VALUES (?, ?)')
            .run(migrationId, new Date().toISOString());
    });

    apply();
    return true;
}

function applyBundledDataMigrations(database) {
    if (!fs.existsSync(DATA_MIGRATIONS_DIR)) return;

    const migrationFiles = fs.readdirSync(DATA_MIGRATIONS_DIR)
        .filter(fileName => fileName.endsWith('.json'))
        .sort();
    for (const fileName of migrationFiles) {
        const migrationPath = path.join(DATA_MIGRATIONS_DIR, fileName);
        const migration = JSON.parse(fs.readFileSync(migrationPath, 'utf8'));
        applyDataMigration(database, migration);
    }
}

function ensureInitialAdmin() {
    const hasAdmin = db.prepare("SELECT 1 FROM users WHERE role = 'administrator' LIMIT 1").get();
    if (hasAdmin) {
        return;
    }

    const normalized = normalizeStoredUser({
        username: INITIAL_ADMIN_USERNAME,
        password: INITIAL_ADMIN_PASSWORD,
        role: 'administrator',
    });
    db.prepare('INSERT INTO users (username, password, role) VALUES (?, ?, ?)')
        .run(normalized.username, normalized.password, normalized.role);
}

function readUsers() {
    return db.prepare('SELECT username, password, role FROM users').all();
}

function getUserByUsername(username) {
    return db.prepare('SELECT username, password, role FROM users WHERE username = ?').get(username);
}

function countAdministrators() {
    return db.prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'administrator'").get().count;
}

function readClasses() {
    return db.prepare('SELECT name, type FROM classes').all().map(item => ({
        name: item.name,
        type: normalizeTrackType(item.type),
    }));
}

function readTrackTypes() {
    return db.prepare('SELECT name, enabled FROM track').all().map(row => ({
        name: row.name,
        enabled: Boolean(row.enabled),
    }));
}

function readDrivers() {
    return db.prepare("SELECT firstName, lastName, COALESCE(nickname, '') AS nickname FROM drivers ORDER BY lastName, firstName").all();
}

function findDriversByLastName(lastName) {
    return db.prepare("SELECT firstName, lastName, COALESCE(nickname, '') AS nickname FROM drivers WHERE lastName = ? ORDER BY firstName").all(lastName);
}

function readRegistrations() {
    dailyRegistrationReset.check();
    const rows = db.prepare('SELECT name, firstName, lastName, registeredAt, classes FROM registrations').all();
    return Object.fromEntries(
        rows.map(row => [
            row.name,
            {
                name: row.name,
                firstName: row.firstName,
                lastName: row.lastName,
                registeredAt: row.registeredAt,
                classes: JSON.parse(row.classes || '[]'),
            },
        ])
    );
}

function insertUser({ username, password, role }) {
    const normalized = normalizeStoredUser({ username, password, role });
    db.prepare('INSERT INTO users (username, password, role) VALUES (?, ?, ?)')
        .run(normalized.username, normalized.password, normalized.role);
}

function updateUserRecord(originalUsername, { password, role }) {
    if (password != null && password !== '') {
        const hashed = isBcryptHash(password) ? password : hashPassword(password);
        db.prepare('UPDATE users SET role = ?, password = ? WHERE username = ?')
            .run(role, hashed, originalUsername);
    } else {
        db.prepare('UPDATE users SET role = ? WHERE username = ?')
            .run(role, originalUsername);
    }
}

function deleteUserByUsername(username) {
    return db.prepare('DELETE FROM users WHERE username = ?').run(username).changes > 0;
}

function deleteRegistrationByName(name) {
    return db.prepare('DELETE FROM registrations WHERE name = ?').run(name).changes > 0;
}

function deleteDriverByName(firstName, lastName) {
    return db.prepare('DELETE FROM drivers WHERE firstName = ? AND lastName = ?')
        .run(firstName, lastName).changes > 0;
}

function addDriverIfMissing(firstName, lastName, nickname = '') {
    const normalizedFirstName = (firstName || '').trim();
    const normalizedLastName = (lastName || '').trim();
    const normalizedNickname = (nickname || '').trim();
    if (!normalizedFirstName || !normalizedLastName) return;

    db.prepare(`
        INSERT INTO drivers (firstName, lastName, nickname) VALUES (?, ?, ?)
        ON CONFLICT(firstName, lastName) DO UPDATE SET nickname =
            CASE WHEN excluded.nickname <> '' THEN excluded.nickname ELSE drivers.nickname END
    `).run(normalizedFirstName, normalizedLastName, normalizedNickname);
}

function updateDriverNickname(firstName, lastName, nickname) {
    return db.prepare('UPDATE drivers SET nickname = ? WHERE firstName = ? AND lastName = ?')
        .run((nickname || '').trim(), firstName, lastName).changes > 0;
}

function replaceAllClasses(list) {
    const normalized = list.map(item => ({
        ...item,
        type: normalizeTrackType(item.type),
    }));
    const insert = db.prepare('INSERT OR REPLACE INTO classes (name, type) VALUES (?, ?)');
    const transaction = db.transaction((items) => {
        db.prepare('DELETE FROM classes').run();
        for (const item of items) {
            insert.run(item.name, item.type);
        }
    });
    transaction(normalized);
}

function saveEditableClasses(list, expectedClasses) {
    const invalid = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
    if (expectedClasses !== undefined && (!Array.isArray(expectedClasses) || expectedClasses.some(item =>
        !item || typeof item !== 'object' || Array.isArray(item)
        || typeof item.name !== 'string' || !item.name.trim() || typeof item.type !== 'string'
    ))) {
        throw invalid('expectedClasses must be a snapshot of class names and track types.');
    }
    const snapshot = items => JSON.stringify(items.map(item =>
        JSON.stringify([item.name, normalizeTrackType(item.type)])).sort());
    const finalNames = new Set();
    const claimedNames = new Set();
    const renames = new Map();
    const normalized = list.map(item => {
        if (!item || typeof item !== 'object' || Array.isArray(item)
            || typeof item.name !== 'string' || !item.name.trim()
            || (item.type !== undefined && typeof item.type !== 'string')) {
            throw invalid('Every class needs a non-empty name and a valid track type.');
        }
        const name = item.name.trim();
        const foldedName = name.toLowerCase();
        if (finalNames.has(foldedName)) {
            throw invalid(`A class named "${name}" already exists.`);
        }
        finalNames.add(foldedName);
        if (Object.hasOwn(item, 'originalName')) {
            if (typeof item.originalName !== 'string' || !item.originalName.trim()
                || claimedNames.has(item.originalName)) {
                throw invalid('Each existing class must have a unique, non-empty original name.');
            }
            claimedNames.add(item.originalName);
            if (item.originalName !== name) renames.set(item.originalName, name);
        }
        return { name, type: normalizeTrackType(item.type) };
    });

    const save = db.transaction(() => {
        const currentClasses = readClasses();
        if (expectedClasses !== undefined && snapshot(expectedClasses) !== snapshot(currentClasses)) {
            throw invalid('Classes changed on another device. Close and reopen Edit Classes, then try again.', 409);
        }
        const currentNames = new Set(currentClasses.map(item => item.name));
        for (const originalName of claimedNames) {
            if (!currentNames.has(originalName)) {
                throw invalid('A class changed or was removed. Reload Edit Classes before saving.', 409);
            }
        }
        for (const [originalName, name] of renames) {
            const occupied = currentClasses.find(item => item.name !== originalName
                && item.name.toLowerCase() === name.toLowerCase());
            if (occupied && !renames.has(occupied.name)) {
                throw invalid(`A class named "${name}" already exists. Rename it before using that name.`);
            }
        }

        let registrationsChanged = false;
        if (renames.size > 0) {
            const rows = db.prepare('SELECT name, classes FROM registrations').all().map(row => ({
                name: row.name, classes: JSON.parse(row.classes || '[]'),
            }));
            for (const name of renames.values()) {
                if (!renames.has(name) && rows.some(row => row.classes.includes(name))) {
                    throw invalid(`Registrations already use "${name}" as a previous class. Choose a different name.`, 409);
                }
            }
            const update = db.prepare('UPDATE registrations SET classes = ? WHERE name = ?');
            for (const row of rows) {
                const previousClasses = row.classes;
                if (!previousClasses.some(name => renames.has(name))) continue;
                const nextClasses = [...new Set(previousClasses.map(name => renames.get(name) || name))];
                if (JSON.stringify(nextClasses) !== JSON.stringify(previousClasses)) {
                    update.run(JSON.stringify(nextClasses), row.name);
                    registrationsChanged = true;
                }
            }
        }
        replaceAllClasses(normalized);
        return registrationsChanged;
    });
    return { classes: normalized, registrationsChanged: save() };
}

function replaceClassesForType(type, list) {
    const normalizedType = normalizeTrackType(type);
    const names = list
        .map(item => (typeof item === 'string' ? item : item?.name))
        .map(name => (name || '').trim())
        .filter(Boolean);
    const insert = db.prepare('INSERT OR REPLACE INTO classes (name, type) VALUES (?, ?)');
    const transaction = db.transaction((classNames) => {
        db.prepare('DELETE FROM classes WHERE type = ?').run(normalizedType);
        for (const name of classNames) {
            insert.run(name, normalizedType);
        }
    });
    transaction(names);
}

function replaceAllTrackTypes(types) {
    const normalized = types.map(normalizeTrackConfig);
    const insert = db.prepare('INSERT OR REPLACE INTO track (name, enabled) VALUES (?, ?)');
    const transaction = db.transaction((items) => {
        db.prepare('DELETE FROM track').run();
        for (const item of items) {
            insert.run(item.name, item.enabled ? 1 : 0);
        }
    });
    transaction(normalized);
}

function replaceAllDrivers(drivers) {
    const insert = db.prepare('INSERT OR IGNORE INTO drivers (firstName, lastName, nickname) VALUES (?, ?, ?)');
    const transaction = db.transaction((items) => {
        db.prepare('DELETE FROM drivers').run();
        for (const driver of items) {
            const firstName = (driver?.firstName || '').trim();
            const lastName = (driver?.lastName || '').trim();
            const nickname = (driver?.nickname || '').trim();
            if (firstName && lastName) {
                insert.run(firstName, lastName, nickname);
            }
        }
    });
    transaction(drivers);
}

function replaceAllRegistrations(regs) {
    const insert = db.prepare(
        'INSERT OR REPLACE INTO registrations (name, firstName, lastName, registeredAt, classes) VALUES (?, ?, ?, ?, ?)'
    );
    const transaction = db.transaction((items) => {
        db.prepare('DELETE FROM registrations').run();
        for (const [name, value] of Object.entries(items)) {
            insert.run(
                name,
                value.firstName || '',
                value.lastName || '',
                value.registeredAt || new Date().toISOString(),
                JSON.stringify(value.classes || [])
            );
        }
    });
    transaction(regs);
}

function replaceDriversAndRegistrations(drivers, regs) {
    const insertDriver = db.prepare(
        'INSERT OR IGNORE INTO drivers (firstName, lastName, nickname) VALUES (?, ?, ?)'
    );
    const insertRegistration = db.prepare(
        'INSERT OR REPLACE INTO registrations (name, firstName, lastName, registeredAt, classes) VALUES (?, ?, ?, ?, ?)'
    );
    const transaction = db.transaction(() => {
        db.prepare('DELETE FROM drivers').run();
        for (const driver of drivers) {
            const firstName = (driver?.firstName || '').trim();
            const lastName = (driver?.lastName || '').trim();
            const nickname = (driver?.nickname || '').trim();
            if (firstName && lastName) {
                insertDriver.run(firstName, lastName, nickname);
            }
        }

        db.prepare('DELETE FROM registrations').run();
        for (const [name, value] of Object.entries(regs)) {
            insertRegistration.run(
                name,
                value.firstName || '',
                value.lastName || '',
                value.registeredAt || new Date().toISOString(),
                JSON.stringify(value.classes || [])
            );
        }
    });
    transaction();
}

function normalizeUser(user) {
    const username = (user?.username || '').trim();
    const password = String(user?.password || '');
    const role = user?.role === 'administrator' ? 'administrator' : 'user';

    return {
        username,
        password,
        role,
    };
}

function isBcryptHash(password) {
    return /^\$2[aby]\$\d{2}\$/.test(password || '');
}

function hashPassword(password) {
    return bcrypt.hashSync(String(password || ''), BCRYPT_SALT_ROUNDS);
}

function normalizeStoredUser(user) {
    const normalized = normalizeUser(user);
    return {
        ...normalized,
        password: normalized.password
            ? (isBcryptHash(normalized.password) ? normalized.password : hashPassword(normalized.password))
            : '',
    };
}

function normalizeTrackType(type) {
    const value = (type || '').trim();
    if (!value) return 'Other';
    return value;
}

function normalizeTrackConfig(track) {
    if (typeof track === 'string') {
        return {
            name: normalizeTrackType(track),
            enabled: true,
        };
    }

    const normalizedName = normalizeTrackType(track?.name);
    return {
        name: normalizedName,
        enabled: track?.enabled !== false,
    };
}

function broadcastRegistrationsUpdated() {
    io.emit('registrationsUpdated');
}

function broadcastClassesUpdated() {
    io.emit('classesUpdated');
}

function parseCookies(cookieHeader = '') {
    return cookieHeader
        .split(';')
        .map(part => part.trim())
        .filter(Boolean)
        .reduce((cookies, pair) => {
            const separatorIndex = pair.indexOf('=');
            if (separatorIndex === -1) {
                return cookies;
            }

            const key = pair.slice(0, separatorIndex).trim();
            const value = pair.slice(separatorIndex + 1).trim();
            cookies[key] = decodeURIComponent(value);
            return cookies;
        }, {});
}

function getAdminSessionToken(req) {
    const cookies = parseCookies(req.headers.cookie);
    return cookies[ADMIN_COOKIE_NAME];
}

function getAdminSession(req) {
    const token = getAdminSessionToken(req);
    const session = token ? adminSessions.get(token) : null;
    if (!session?.username) {
        return null;
    }

    const user = getUserByUsername(session.username);
    if (!user) {
        if (token) {
            adminSessions.delete(token);
        }
        return null;
    }

    return {
        username: user.username,
        role: user.role,
    };
}

function isAuthenticated(req) {
    return Boolean(getAdminSession(req));
}

function isAdminAuthenticated(req) {
    return getAdminSession(req)?.role === 'administrator';
}

function setAdminCookie(res, token) {
    const cookieParts = [
        `${ADMIN_COOKIE_NAME}=${encodeURIComponent(token)}`,
        'HttpOnly',
        'Path=/',
        'SameSite=Lax',
    ];

    if (isProduction) {
        cookieParts.push('Secure');
    }

    res.setHeader('Set-Cookie', cookieParts.join('; '));
}

function clearAdminCookie(res) {
    const cookieParts = [
        `${ADMIN_COOKIE_NAME}=`,
        'HttpOnly',
        'Path=/',
        'SameSite=Lax',
        'Max-Age=0',
    ];

    if (isProduction) {
        cookieParts.push('Secure');
    }

    res.setHeader('Set-Cookie', cookieParts.join('; '));
}

function requireAuthenticated(req, res, next) {
    if (!isAuthenticated(req)) {
        return res.status(401).json({ error: 'Admin login required' });
    }

    next();
}

function requireAdmin(req, res, next) {
    if (!isAdminAuthenticated(req)) {
        return res.status(403).json({ error: 'Admin access required' });
    }

    next();
}

function csvCell(value) {
    return `"${String(value ?? '').replace(/"/g, '""')}"`;
}

function buildRegistrationCsv(trackName) {
    const regs = readRegistrations();
    const classes = readClasses();
    const trackLabel = trackName ? normalizeTrackType(trackName) : null;
    const classNames = trackLabel
        ? classes.filter(item => item.type === trackLabel).map(item => item.name)
        : null;
    const classNameSet = classNames ? new Set(classNames) : null;
    const lines = ['FirstName,LastName,ClassName,IsPaid'];

    Object.values(regs).forEach(r => {
        const firstName = r.firstName || '';
        const lastName = r.lastName || '';
        (r.classes || []).forEach(c => {
            if (!classNameSet || classNameSet.has(c)) {
                lines.push(`${csvCell(firstName)},${csvCell(lastName)},${csvCell(c)},"True"`);
            }
        });
    });

    return {
        csv: lines.join('\n'),
        trackLabel,
    };
}

initializeDatabase();
const dailyRegistrationReset = createDailyRegistrationReset({
    database: db,
    timeZone: process.env.REGISTRATION_TIME_ZONE || 'America/Chicago',
    onReset: broadcastRegistrationsUpdated,
});
dailyRegistrationReset.start();

function normalizeMatchText(value) {
    return String(value || '')
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim()
        .replace(/\s+/g, ' ');
}

function levenshteinDistance(left, right) {
    const a = normalizeMatchText(left);
    const b = normalizeMatchText(right);
    const previous = Array.from({ length: b.length + 1 }, (_, index) => index);

    for (let row = 1; row <= a.length; row += 1) {
        const current = [row];
        for (let column = 1; column <= b.length; column += 1) {
            current[column] = Math.min(
                current[column - 1] + 1,
                previous[column] + 1,
                previous[column - 1] + (a[row - 1] === b[column - 1] ? 0 : 1)
            );
        }
        previous.splice(0, previous.length, ...current);
    }

    return previous[b.length];
}

function driverNameVariants(driver) {
    const nickname = String(driver.nickname || '').trim();
    return [
        `${driver.firstName} ${driver.lastName}`,
        `${driver.lastName} ${driver.firstName}`,
        nickname,
        nickname ? `${nickname} ${driver.lastName}` : '',
        nickname ? `${driver.lastName} ${nickname}` : '',
        nickname ? `${driver.firstName} ${nickname} ${driver.lastName}` : '',
    ].filter(Boolean);
}

function driverSimilarity(candidateName, driver) {
    const candidate = normalizeMatchText(candidateName);
    return Math.max(...driverNameVariants(driver).map(variant => {
        const normalizedVariant = normalizeMatchText(variant);
        const distance = levenshteinDistance(candidate, normalizedVariant);
        const length = Math.max(candidate.length, normalizedVariant.length, 1);
        return Math.max(0, 1 - (distance / length));
    }));
}

function findExactDriver(candidateName, drivers) {
    const candidate = normalizeMatchText(candidateName);
    if (!candidate) return null;
    return drivers.find(driver => driverNameVariants(driver)
        .some(variant => normalizeMatchText(variant) === candidate)) || null;
}

function findDriverSuggestions(firstName, lastName, rawName, drivers) {
    // Match the transcription, not a name the model may have substituted from the roster.
    const candidateName = String(rawName || '').trim() || `${firstName || ''} ${lastName || ''}`.trim();
    return drivers
        .map(driver => ({
            firstName: driver.firstName,
            lastName: driver.lastName,
            nickname: driver.nickname || '',
            similarity: driverSimilarity(candidateName, driver),
        }))
        .filter(driver => driver.similarity >= 0.55)
        .sort((left, right) => right.similarity - left.similarity)
        .slice(0, 3);
}

function buildSheetExtractionSchema(classNames, trackName) {
    const classSelection = {
        type: 'object',
        additionalProperties: false,
        properties: {
            className: { type: 'string', enum: classNames },
            selected: { type: 'boolean' },
            crossedOut: { type: 'boolean' },
            confidence: { type: 'number', minimum: 0, maximum: 1 },
        },
        required: ['className', 'selected', 'crossedOut', 'confidence'],
    };

    return {
        type: 'object',
        additionalProperties: false,
        properties: {
            trackName: { type: 'string', enum: [trackName] },
            rows: {
                type: 'array',
                items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                        rowNumber: { type: 'integer' },
                        rawName: { type: 'string' },
                        firstName: { type: 'string' },
                        lastName: { type: 'string' },
                        nameConfidence: { type: 'number', minimum: 0, maximum: 1 },
                        crossedOut: { type: 'boolean' },
                        classSelections: {
                            type: 'array',
                            items: classSelection,
                        },
                        notes: { type: 'string' },
                    },
                    required: [
                        'rowNumber',
                        'rawName',
                        'firstName',
                        'lastName',
                        'nameConfidence',
                        'crossedOut',
                        'classSelections',
                        'notes',
                    ],
                },
            },
        },
        required: ['trackName', 'rows'],
    };
}

function buildSheetAnalysisRequest({ imageBuffer, mimeType, trackName, raceClasses, drivers }) {
    const classNames = raceClasses.map(item => item.name);
    const driverNames = drivers.map(driver => {
        const nickname = String(driver.nickname || '').trim();
        return nickname
            ? `${driver.firstName} ${driver.lastName} (nickname: ${nickname})`
            : `${driver.firstName} ${driver.lastName}`;
    });
    const model = getSheetVisionModel();
    const isAstra = /^gpt-6(?:\.[23])?-astra(-|$)/.test(model);
    const supportsOriginalDetail = /^gpt-6-astra(-|$)/.test(model)
        || /^gpt-5\.6-(terra|sol|luna)(-|$)/.test(model);
    const defaultImageDetail = supportsOriginalDetail ? 'original' : isAstra ? 'auto' : 'high';
    const prompt = [
        'Read this photographed RacePlaceRC registration sheet.',
        `The verified track is: ${trackName}.`,
        `Allowed race classes (this is NOT the photographed column order): ${JSON.stringify(classNames)}.`,
        'First read the printed column headers and locate the table grid. Map each physical column to its printed class name; never assume the supplied class list is in sheet order.',
        'The RP-RC-1 footer, if visible, lists the printed class order and can corroborate the headers. Older sheets may have different columns. Do not shift marks into a neighboring column or substitute an unknown class.',
        `Known driver names are: ${driverNames.length ? driverNames.join('; ') : '(none)'}.`,
        'Return every non-empty handwritten racer row, including rows that were crossed out.',
        'Copy rawName literally from the handwriting before consulting known drivers. Never replace rawName with a roster name. Names may be written first-last or last-first.',
        'Use known drivers only as spelling evidence for firstName and lastName when the visible handwriting supports the match. Do not force an unfamiliar or ambiguous name into the roster.',
        'Preserve an unknown handwritten name as closely as possible and split it into likely firstName and lastName.',
        'Set the row crossedOut field true only when the racer name or the entire row is clearly scratched through or canceled.',
        'For every returned row, include every supplied race class once and in order.',
        'Follow each racer row across the grid, accounting for camera tilt. Ignore printed row numbers, grid lines, empty checkbox outlines, shadows, and marks in adjacent rows.',
        'An X or check inside a race cell is an active selection, not a cancellation by itself. Only treat a mark as canceled when additional strike-through or scribbling clearly cancels it.',
        'For a race cell, set selected true only for a clear active mark. Set crossedOut true when a previous mark was clearly scratched out or canceled, and set selected false for that cell.',
        'A race selection cannot be both selected and crossedOut. Use false for both when the cell is blank.',
        'Confidence values must be between 0 and 1. Use notes for ambiguous scratch-outs, overwritten marks, or unclear handwriting.',
        'Confidence describes certainty of the cell interpretation, including blank cells. If a header or mark is unreadable or a supplied class is missing, leave selected false, use confidence below 0.7, and explain in notes. Do not guess.',
        'Before returning, recheck every name and selected cell against its row and printed column header.',
    ].join('\n');

    return {
        model,
        service_tier: process.env.OPENAI_SERVICE_TIER || 'default',
        ...(isAstra ? { reasoning: { effort: 'high' } } : {}),
        store: false,
        input: [
            {
                role: 'user',
                content: [
                    { type: 'input_text', text: prompt },
                    {
                        type: 'input_image',
                        image_url: `data:${mimeType};base64,${imageBuffer.toString('base64')}`,
                        detail: process.env.OPENAI_VISION_DETAIL || defaultImageDetail,
                    },
                ],
            },
        ],
        text: {
            format: {
                type: 'json_schema',
                name: 'race_registration_sheet',
                strict: true,
                schema: buildSheetExtractionSchema(classNames, trackName),
            },
        },
    };
}

function getSheetVisionModel() {
    return process.env.OPENAI_VISION_MODEL || 'gpt-6.3-astra';
}

async function analyzeRegistrationSheet(options) {
    if (!process.env.OPENAI_API_KEY) {
        const error = new Error('Set OPENAI_API_KEY on the server to enable GPT sheet scanning');
        error.statusCode = 503;
        throw error;
    }
    const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
    const response = await client.responses.create(buildSheetAnalysisRequest(options));

    if (!response.output_text) {
        throw new Error('GPT did not return registration sheet data');
    }

    return JSON.parse(response.output_text);
}

function prepareSheetRows(extraction, raceClasses, drivers) {
    const availableClassNames = new Set(raceClasses.map(item => item.name));

    return (Array.isArray(extraction?.rows) ? extraction.rows : [])
        .filter(row => row && String(row.rawName || `${row.firstName || ''} ${row.lastName || ''}`).trim())
        .map((row, index) => {
            const firstName = String(row.firstName || '').trim();
            const lastName = String(row.lastName || '').trim();
            const rawName = String(row.rawName || `${firstName} ${lastName}`).trim();
            const suggestions = findDriverSuggestions(firstName, lastName, rawName, drivers);
            const bestSuggestion = suggestions[0];
            const runnerUp = suggestions[1];
            const hasClearMatch = bestSuggestion?.similarity >= 0.88 &&
                (!runnerUp || bestSuggestion.similarity - runnerUp.similarity >= 0.08);
            const classes = (Array.isArray(row.classSelections) ? row.classSelections : [])
                .filter(item => item?.selected && !item?.crossedOut && availableClassNames.has(item.className))
                .map(item => item.className);
            const crossedOutClasses = (Array.isArray(row.classSelections) ? row.classSelections : [])
                .filter(item => item?.crossedOut && availableClassNames.has(item.className))
                .map(item => item.className);
            const lowConfidenceMarks = (Array.isArray(row.classSelections) ? row.classSelections : [])
                .filter(item => availableClassNames.has(item?.className) &&
                    (!Number.isFinite(item.confidence) || item.confidence < 0.7))
                .map(item => item.className);
            const warnings = [];
            const crossedOut = row.crossedOut === true;

            if (crossedOut) warnings.push('Racer row appears crossed out');
            if (crossedOutClasses.length) warnings.push(`Crossed-out race marks: ${crossedOutClasses.join(', ')}`);
            if (!Number.isFinite(row.nameConfidence) || row.nameConfidence < 0.75) warnings.push('Check the handwritten name');
            if (bestSuggestion && !hasClearMatch) warnings.push('Confirm the driver match');
            if (lowConfidenceMarks.length) warnings.push(`Check race marks: ${lowConfidenceMarks.join(', ')}`);
            if (!classes.length) warnings.push('No race class was selected');
            if (!firstName || !lastName) warnings.push('First and last name are required');

            return {
                id: crypto.randomUUID(),
                rowNumber: Number.isInteger(row.rowNumber) ? row.rowNumber : index + 1,
                rawName,
                firstName: hasClearMatch ? bestSuggestion.firstName : firstName,
                lastName: hasClearMatch ? bestSuggestion.lastName : lastName,
                nameConfidence: Math.max(0, Math.min(1, Number(row.nameConfidence) || 0)),
                classes: [...new Set(classes)],
                crossedOut,
                crossedOutClasses: [...new Set(crossedOutClasses)],
                existingDriver: hasClearMatch ? {
                    firstName: bestSuggestion.firstName,
                    lastName: bestSuggestion.lastName,
                    nickname: bestSuggestion.nickname || '',
                } : null,
                suggestions,
                isNewDriver: !hasClearMatch,
                included: !crossedOut,
                notes: String(row.notes || '').trim(),
                warnings,
            };
        });
}

function uploadRegistrationSheet(req, res, next) {
    sheetUpload.single('sheet')(req, res, error => {
        if (!error) return next();
        const message = error.code === 'LIMIT_FILE_SIZE'
            ? 'The sheet image must be 10 MB or smaller'
            : error.message;
        res.status(400).json({ error: message });
    });
}

app.get('/classes', (req, res) => {
    res.json(readClasses());
});

app.get('/registration-settings', (req, res) => {
    res.json({ resetTimeZone: dailyRegistrationReset.timeZone });
});

app.get('/admin/session', (req, res) => {
    const session = getAdminSession(req);
    res.json({
        authenticated: Boolean(session),
        username: session?.username || null,
        role: session?.role || null,
    });
});

app.post('/admin/login', (req, res) => {
    const { username, password } = req.body || {};
    const normalizedUsername = (username || '').trim();
    const user = getUserByUsername(normalizedUsername);

    if (!user || !bcrypt.compareSync(String(password || ''), user.password)) {
        return res.status(401).json({ error: 'Invalid username or password' });
    }

    const token = crypto.randomBytes(24).toString('hex');
    adminSessions.set(token, {
        username: user.username,
    });
    setAdminCookie(res, token);
    res.json({
        success: true,
        username: user.username,
        role: user.role,
    });
});

app.post('/admin/logout', requireAuthenticated, (req, res) => {
    const token = getAdminSessionToken(req);
    if (token) {
        adminSessions.delete(token);
    }

    clearAdminCookie(res);
    res.json({ success: true });
});

app.get('/admin/users', requireAdmin, (req, res) => {
    const users = readUsers().map(user => ({
        username: user.username,
        role: user.role,
    }));

    res.json(users);
});

app.post('/admin/users', requireAdmin, (req, res) => {
    const { username, password, role } = req.body || {};
    const normalizedUsername = (username || '').trim();
    const normalizedPassword = String(password || '');
    const normalizedRole = role === 'administrator' ? 'administrator' : 'user';

    if (!normalizedUsername || !normalizedPassword) {
        return res.status(400).json({ error: 'username and password are required' });
    }

    try {
        insertUser({
            username: normalizedUsername,
            password: normalizedPassword,
            role: normalizedRole,
        });
    } catch (err) {
        if (err.code === 'SQLITE_CONSTRAINT_PRIMARYKEY' || err.code === 'SQLITE_CONSTRAINT_UNIQUE') {
            return res.status(400).json({ error: 'A user with that username already exists' });
        }
        throw err;
    }

    res.json({ success: true });
});

app.put('/admin/users/:username', requireAdmin, (req, res) => {
    const originalUsername = decodeURIComponent(req.params.username || '').trim();
    const { password, role } = req.body || {};
    const normalizedPassword = password == null ? null : String(password);
    const normalizedRole = role === 'administrator' ? 'administrator' : 'user';
    const user = getUserByUsername(originalUsername);

    if (!user) {
        return res.status(404).json({ error: 'User not found' });
    }

    if (
        user.role === 'administrator' &&
        normalizedRole !== 'administrator' &&
        countAdministrators() <= 1
    ) {
        return res.status(400).json({ error: 'At least one admin user is required' });
    }

    updateUserRecord(user.username, {
        password: normalizedPassword,
        role: normalizedRole,
    });

    res.json({ success: true });
});

app.delete('/admin/users/:username', requireAdmin, (req, res) => {
    const username = decodeURIComponent(req.params.username || '').trim();
    const userToDelete = getUserByUsername(username);

    if (!userToDelete) {
        return res.status(404).json({ error: 'User not found' });
    }

    if (userToDelete.role === 'administrator' && countAdministrators() <= 1) {
        return res.status(400).json({ error: 'At least one admin user is required' });
    }

    deleteUserByUsername(userToDelete.username);

    for (const [token, session] of adminSessions.entries()) {
        if (session.username === userToDelete.username) {
            adminSessions.delete(token);
        }
    }

    res.json({ success: true });
});

app.get('/track', (req, res) => {
    res.json(readTrackTypes());
});

app.post('/track', requireAuthenticated, (req, res) => {
    const { trackTypes } = req.body;
    if (!Array.isArray(trackTypes)) {
        return res.status(400).json({ error: 'trackTypes must be array' });
    }

    try {
        replaceAllTrackTypes(trackTypes);
        broadcastClassesUpdated();
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/drivers', (req, res) => {
    const name = (req.query.name || '').trim().toLowerCase();
    const lastName = (req.query.lastName || '').trim().toLowerCase();

    if (!name && !lastName && !isAuthenticated(req)) {
        return res.status(401).json({ error: 'Admin login required' });
    }

    const drivers = readDrivers();
    if (name) {
        const terms = name.split(/\s+/);
        const matches = drivers.filter(driver => {
            const nameParts = [driver.firstName, driver.lastName, driver.nickname]
                .map(part => (part || '').trim().toLowerCase());
            return terms.every(term => nameParts.some(part => part.includes(term)));
        });
        return res.json(matches);
    }
    if (!lastName) {
        return res.json(drivers);
    }
    res.json(findDriversByLastName(lastName));
});

app.post('/drivers', requireAuthenticated, (req, res) => {
    const { firstName, lastName, nickname } = req.body;
    if (!firstName || !lastName) {
        return res.status(400).json({ error: 'firstName and lastName are required' });
    }
    if (String(nickname || '').trim().length > 80) {
        return res.status(400).json({ error: 'nickname must be 80 characters or fewer' });
    }
    addDriverIfMissing(firstName, lastName, nickname);
    res.json({ success: true });
});

app.put('/drivers', requireAuthenticated, (req, res) => {
    const firstName = String(req.body?.firstName || '').trim();
    const lastName = String(req.body?.lastName || '').trim();
    const nickname = String(req.body?.nickname || '').trim();
    if (!firstName || !lastName) {
        return res.status(400).json({ error: 'firstName and lastName are required' });
    }
    if (nickname.length > 80) {
        return res.status(400).json({ error: 'nickname must be 80 characters or fewer' });
    }
    if (!updateDriverNickname(firstName, lastName, nickname)) {
        return res.status(404).json({ error: 'Driver not found' });
    }
    res.json({ success: true });
});

app.delete('/drivers', requireAuthenticated, (req, res) => {
    const firstName = (req.query.firstName || '').trim();
    const lastName = (req.query.lastName || '').trim();
    if (!firstName || !lastName) {
        return res.status(400).json({ error: 'firstName and lastName query params required' });
    }
    deleteDriverByName(firstName, lastName);
    res.json({ success: true });
});

app.post(
    '/admin/sheet-import/analyze',
    requireAuthenticated,
    uploadRegistrationSheet,
    async (req, res) => {
        const trackName = String(req.body?.trackName || '').trim();
        const track = readTrackTypes().find(item => item.name === trackName);
        const raceClasses = readClasses().filter(item => item.type === trackName);

        if (!track || raceClasses.length === 0) {
            return res.status(400).json({ error: 'Select a track with configured race classes' });
        }
        if (!req.file) {
            return res.status(400).json({ error: 'Take or select a registration sheet photo' });
        }

        try {
            const drivers = readDrivers();
            const extraction = await analyzeRegistrationSheet({
                imageBuffer: req.file.buffer,
                mimeType: req.file.mimetype,
                trackName,
                raceClasses,
                drivers,
            });
            const rows = prepareSheetRows(extraction, raceClasses, drivers);
            res.json({
                trackName,
                raceClasses,
                rows,
                model: getSheetVisionModel(),
            });
        } catch (error) {
            console.error('Unable to analyze registration sheet:', error);
            const statusCode = error.statusCode === 503
                ? 503
                : (error.status === 429 ? 429 : 502);
            res.status(statusCode).json({ error: error.message || 'Unable to analyze registration sheet' });
        }
    }
);

app.post('/admin/sheet-import/commit', requireAuthenticated, (req, res) => {
    const trackName = String(req.body?.trackName || '').trim();
    const rows = req.body?.rows;
    const raceClasses = readClasses().filter(item => item.type === trackName);
    const availableClassNames = new Set(raceClasses.map(item => item.name));

    if (!trackName || raceClasses.length === 0) {
        return res.status(400).json({ error: 'The selected track has no configured race classes' });
    }
    if (!Array.isArray(rows) || rows.length === 0 || rows.length > 100) {
        return res.status(400).json({ error: 'Include between 1 and 100 verified racer rows' });
    }

    const verifiedRows = rows
        .filter(row => row?.included !== false)
        .map(row => ({
            firstName: String(row.firstName || '').trim().replace(/\s+/g, ' '),
            lastName: String(row.lastName || '').trim().replace(/\s+/g, ' '),
            classes: [...new Set(Array.isArray(row.classes) ? row.classes : [])],
        }));

    const invalidRow = verifiedRows.find(row =>
        !row.firstName ||
        !row.lastName ||
        row.firstName.length > 80 ||
        row.lastName.length > 80 ||
        row.classes.length === 0 ||
        row.classes.some(className => !availableClassNames.has(className))
    );
    if (invalidRow) {
        return res.status(400).json({
            error: 'Every included racer needs a valid first name, last name, and at least one race class',
        });
    }
    if (verifiedRows.length === 0) {
        return res.status(400).json({ error: 'Include at least one verified racer' });
    }

    try {
        const registrations = readRegistrations();
        const drivers = readDrivers();
        let newDriverCount = 0;

        verifiedRows.forEach(row => {
            const submittedName = `${row.firstName} ${row.lastName}`;
            const existingDriver = findExactDriver(submittedName, drivers);
            const canonicalFirstName = existingDriver?.firstName || row.firstName;
            const canonicalLastName = existingDriver?.lastName || row.lastName;
            const canonicalName = `${canonicalFirstName} ${canonicalLastName}`;

            if (!existingDriver) {
                drivers.push({ firstName: canonicalFirstName, lastName: canonicalLastName, nickname: '' });
                newDriverCount += 1;
            }

            const existingKey = Object.keys(registrations).find(key =>
                normalizeMatchText(key) === normalizeMatchText(canonicalName)
            );
            const existingRegistration = existingKey ? registrations[existingKey] : null;
            if (existingKey && existingKey !== canonicalName) {
                delete registrations[existingKey];
            }
            registrations[canonicalName] = {
                name: canonicalName,
                firstName: canonicalFirstName,
                lastName: canonicalLastName,
                classes: [...new Set([...(existingRegistration?.classes || []), ...row.classes])],
                registeredAt: existingRegistration?.registeredAt || new Date().toISOString(),
            };
        });

        replaceDriversAndRegistrations(drivers, registrations);
        broadcastRegistrationsUpdated();
        res.json({
            success: true,
            importedCount: verifiedRows.length,
            newDriverCount,
            downloadUrl: `/download/${encodeURIComponent(trackName)}`,
        });
    } catch (error) {
        console.error('Unable to import verified registration sheet:', error);
        res.status(500).json({ error: 'Unable to save the verified registration sheet' });
    }
});

app.get('/backup', requireAuthenticated, (req, res) => {
    const backup = {
        classes: readClasses(),
        registrations: readRegistrations(),
        trackTypes: readTrackTypes(),
        drivers: readDrivers(),
    };
    const filename = `raceplace-backup-${new Date().toISOString().slice(0, 10)}.json`;
    res.setHeader('Content-disposition', `attachment; filename=${filename}`);
    res.set('Content-Type', 'application/json');
    res.send(JSON.stringify(backup, null, 2));
});

app.post('/restore', requireAuthenticated, (req, res) => {
    try {
        const { classes, classesByType, registrations, trackTypes, drivers } = req.body;
        if (Array.isArray(classes)) replaceAllClasses(classes);
        if (classesByType && typeof classesByType === 'object' && !Array.isArray(classesByType)) {
            for (const [type, classList] of Object.entries(classesByType)) {
                if (!Array.isArray(classList)) {
                    throw new Error(`Classes for ${type} must be an array`);
                }
                replaceClassesForType(type, classList);
            }
        }
        if (registrations && typeof registrations === 'object') replaceAllRegistrations(registrations);
        if (Array.isArray(trackTypes)) replaceAllTrackTypes(trackTypes);
        if (Array.isArray(drivers)) replaceAllDrivers(drivers);
        dailyRegistrationReset.check();
        broadcastRegistrationsUpdated();
        broadcastClassesUpdated();
        res.json({ success: true });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

app.post('/classes', requireAuthenticated, (req, res) => {
    const classes = req.body?.classes;
    if (!Array.isArray(classes)) {
        return res.status(400).json({ error: 'classes must be array' });
    }
    try {
        const saved = saveEditableClasses(classes, req.body?.expectedClasses);
        broadcastClassesUpdated();
        if (saved.registrationsChanged) broadcastRegistrationsUpdated();
        res.json({ success: true, classes: saved.classes });
    } catch (err) {
        if (!err.statusCode) console.error('Error saving classes:', err);
        res.status(err.statusCode || 500).json({ error: err.message });
    }
});

app.get('/registrations', (req, res) => {
    const regs = readRegistrations();
    res.json(regs);
});

app.post('/registrations', requireAuthenticated, (req, res) => {
    const firstName = typeof req.body?.firstName === 'string'
        ? req.body.firstName.trim().replace(/\s+/g, ' ') : '';
    const lastName = typeof req.body?.lastName === 'string'
        ? req.body.lastName.trim().replace(/\s+/g, ' ') : '';
    if (!firstName || !lastName || firstName.length > 80 || lastName.length > 80) {
        return res.status(400).json({ error: 'Enter a first and last name, each 80 characters or fewer.' });
    }

    const selectedClasses = req.body?.classes;
    if (!Array.isArray(selectedClasses) || selectedClasses.length === 0 || selectedClasses.some(className =>
        typeof className !== 'string' || !className.trim()
    )) {
        return res.status(400).json({ error: 'Select at least one valid race class.' });
    }
    const nextClasses = [...new Set(selectedClasses)];
    const availableClasses = new Set(readClasses().map(raceClass => raceClass.name));
    if (nextClasses.some(className => !availableClasses.has(className))) {
        return res.status(400).json({ error: 'One or more selected race classes are no longer available.' });
    }

    try {
        const registrations = readRegistrations();
        const exactIdentity = value => value.normalize('NFC').toLowerCase().trim().replace(/\s+/g, ' ');
        const normalizeIdentity = value => value.normalize('NFKD').replace(/\p{M}/gu, '')
            .toLowerCase().trim().replace(/\s+/g, ' ');
        const submittedFirstName = normalizeIdentity(firstName);
        const submittedLastName = normalizeIdentity(lastName);
        const drivers = readDrivers();
        const existingDriver = drivers.find(driver =>
            exactIdentity(driver.firstName) === exactIdentity(firstName)
            && exactIdentity(driver.lastName) === exactIdentity(lastName)
        ) || drivers.find(driver =>
            normalizeIdentity(driver.firstName) === submittedFirstName
            && normalizeIdentity(driver.lastName) === submittedLastName
        );
        const canonicalFirstName = existingDriver?.firstName || firstName;
        const canonicalLastName = existingDriver?.lastName || lastName;
        const name = `${canonicalFirstName} ${canonicalLastName}`;
        if (Object.keys(registrations).some(key => normalizeIdentity(key) === normalizeIdentity(name))) {
            return res.status(409).json({ error: 'This driver is already registered. Use Edit to change their races.' });
        }

        const registration = {
            name,
            firstName: canonicalFirstName,
            lastName: canonicalLastName,
            registeredAt: new Date().toISOString(),
            classes: nextClasses,
        };
        const createRegistration = db.transaction(() => {
            if (!existingDriver) {
                db.prepare('INSERT INTO drivers (firstName, lastName, nickname) VALUES (?, ?, ?)')
                    .run(registration.firstName, registration.lastName, '');
            }
            db.prepare('INSERT INTO registrations (name, firstName, lastName, registeredAt, classes) VALUES (?, ?, ?, ?, ?)')
                .run(name, registration.firstName, registration.lastName, registration.registeredAt, JSON.stringify(nextClasses));
        });
        createRegistration();
        broadcastRegistrationsUpdated();
        res.status(201).json({ success: true, registration });
    } catch (error) {
        console.error('Unable to add registration:', error);
        res.status(500).json({ error: 'Unable to add registration. Please try again.' });
    }
});

app.put('/registrations/:name', requireAuthenticated, (req, res) => {
    // Express already decodes route parameters, including literal percent signs.
    const name = req.params.name || '';
    const registrations = readRegistrations();
    const registration = Object.hasOwn(registrations, name) ? registrations[name] : null;
    if (!registration) {
        return res.status(404).json({ error: 'Registration not found. It may have been deleted or reset.' });
    }

    const selectedClasses = req.body?.classes;
    if (!Array.isArray(selectedClasses) || selectedClasses.some(className =>
        typeof className !== 'string' || !className.trim()
    )) {
        return res.status(400).json({ error: 'classes must be an array of non-empty class names' });
    }
    if (selectedClasses.length === 0) {
        return res.status(400).json({ error: 'Select at least one race class, or delete the registration to cancel it.' });
    }

    const nextClasses = [...new Set(selectedClasses)];
    const allowedClasses = new Set([
        ...readClasses().map(raceClass => raceClass.name),
        ...registration.classes,
    ]);
    if (nextClasses.some(className => !allowedClasses.has(className))) {
        return res.status(400).json({ error: 'One or more selected race classes are no longer available.' });
    }

    const { changes } = db.prepare('UPDATE registrations SET classes = ? WHERE name = ?')
        .run(JSON.stringify(nextClasses), name);
    if (!changes) {
        return res.status(404).json({ error: 'Registration not found. It may have been deleted or reset.' });
    }
    broadcastRegistrationsUpdated();
    res.json({ success: true, registration: { ...registration, classes: nextClasses } });
});

app.delete('/registrations/:name', requireAuthenticated, (req, res) => {
    const name = decodeURIComponent(req.params.name || '').trim();
    if (!name) {
        return res.status(400).json({ error: 'name required' });
    }

    if (!deleteRegistrationByName(name)) {
        return res.status(404).json({ error: 'registration not found' });
    }

    broadcastRegistrationsUpdated();
    res.json({ success: true });
});

app.post('/register', (req, res) => {
    res.status(410).json({ error: 'Public signup is no longer available. Sign in to scan a registration sheet.' });
});

app.get('/download', requireAuthenticated, (req, res) => {
    const { csv } = buildRegistrationCsv();
    const date = new Date().toISOString().slice(0, 10);
    const filename = `${date} Race Registrations.csv`;
    res.setHeader('Content-disposition', `attachment; filename="${filename}"`);
    res.set('Content-Type', 'text/csv');
    res.send(csv);
});

app.get('/download/:trackName', requireAuthenticated, (req, res) => {
    const { csv, trackLabel } = buildRegistrationCsv(req.params.trackName);
    const date = new Date().toISOString().slice(0, 10);
    const filenameLabel = (trackLabel || req.params.trackName || 'Track').replace(/[^\w\s-]/g, '').trim() || 'Track';
    const filename = `${date} ${filenameLabel} Race Registrations.csv`;
    res.setHeader('Content-disposition', `attachment; filename="${filename}"`);
    res.set('Content-Type', 'text/csv');
    res.send(csv);
});

app.post('/reset', requireAuthenticated, (req, res) => {
    replaceAllRegistrations({});
    broadcastRegistrationsUpdated();
    res.json({ success: true });
});

if (isProduction) {
    const buildDir = path.join(__dirname, '../client/build');
    const indexFile = path.join(buildDir, 'index.html');

    app.use(express.static(buildDir));

    app.use((req, res, next) => {
        if (req.method !== 'GET') {
            return next();
        }
        if (!fs.existsSync(indexFile)) {
            return next(new Error(`Missing production build file: ${indexFile}`));
        }

        res.sendFile(indexFile);
    });
}

function closeDatabase() {
    dailyRegistrationReset.stop();
    try {
        db.close();
    } catch (err) {
        console.error('Error closing database:', err);
    }
}

function shutdown() {
    closeDatabase();
    process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

const PORT = process.env.PORT || 4000;
if (require.main === module) {
    server.listen(PORT, () => {
        console.log(`Server started on port ${PORT}`);
    });
}

module.exports = {
    app,
    applyDataMigration,
    buildSheetAnalysisRequest,
    buildSheetExtractionSchema,
    closeDatabase,
    ensureDriverNicknameColumn,
    normalizeMatchText,
    prepareSheetRows,
    replaceClassesForType,
    server,
};
