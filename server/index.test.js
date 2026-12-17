const { after, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const bcrypt = require('bcryptjs');
const Database = require('better-sqlite3');

const testDataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'raceplace-tests-'));
process.env.SQLITE_DB_FILE = path.join(testDataDirectory, 'test.sqlite');
process.env.SKIP_BUNDLED_DATA_MIGRATIONS = 'true';
process.env.REGISTRATION_TIME_ZONE = 'America/Chicago';

const {
    applyDataMigration,
    buildSheetAnalysisRequest,
    buildSheetExtractionSchema,
    closeDatabase,
    ensureDriverNicknameColumn,
    normalizeMatchText,
    prepareSheetRows,
    replaceClassesForType,
    server,
} = require('./index');

const liveSystemMigration = require('./migrations/2026-09-11-live-system.json');

after(() => {
    closeDatabase();
    fs.rmSync(testDataDirectory, { recursive: true, force: true });
});

test('creates the default admin account for an empty database', () => {
    const verificationDb = new Database(process.env.SQLITE_DB_FILE, { readonly: true });
    const user = verificationDb.prepare('SELECT username, password, role FROM users WHERE username = ?').get('admin');
    verificationDb.close();

    assert.equal(user.username, 'admin');
    assert.equal(user.role, 'administrator');
    assert.equal(bcrypt.compareSync('admin', user.password), true);
});

test('adds a separate nickname column to an existing drivers table without losing names', () => {
    const legacyFile = path.join(testDataDirectory, 'legacy.sqlite');
    const legacyDb = new Database(legacyFile);
    legacyDb.exec(`
        CREATE TABLE drivers (
            firstName TEXT NOT NULL COLLATE NOCASE,
            lastName TEXT NOT NULL COLLATE NOCASE,
            PRIMARY KEY (firstName, lastName)
        )
    `);
    legacyDb.prepare('INSERT INTO drivers (firstName, lastName) VALUES (?, ?)').run('Gene', 'Bertman');

    ensureDriverNicknameColumn(legacyDb);

    const columns = legacyDb.prepare('PRAGMA table_info(drivers)').all();
    const driver = legacyDb.prepare('SELECT firstName, lastName, nickname FROM drivers').get();
    legacyDb.close();

    assert.ok(columns.some(column => column.name === 'nickname'));
    assert.deepEqual(driver, { firstName: 'Gene', lastName: 'Bertman', nickname: '' });
});

test('applies the tracked live-system roster and class migration once', () => {
    const migrationFile = path.join(testDataDirectory, 'migration.sqlite');
    const migrationDb = new Database(migrationFile);
    migrationDb.exec(`
        CREATE TABLE classes (name TEXT PRIMARY KEY, type TEXT NOT NULL);
        CREATE TABLE track (name TEXT PRIMARY KEY, enabled INTEGER NOT NULL);
        CREATE TABLE drivers (
            firstName TEXT NOT NULL COLLATE NOCASE,
            lastName TEXT NOT NULL COLLATE NOCASE,
            nickname TEXT NOT NULL DEFAULT '',
            PRIMARY KEY (firstName, lastName)
        );
        CREATE TABLE registrations (
            name TEXT PRIMARY KEY,
            firstName TEXT NOT NULL,
            lastName TEXT NOT NULL,
            registeredAt TEXT NOT NULL,
            classes TEXT NOT NULL
        );
    `);
    migrationDb.prepare('INSERT INTO classes (name, type) VALUES (?, ?)').run('GT12', 'On Road');
    migrationDb.prepare(
        'INSERT INTO registrations (name, firstName, lastName, registeredAt, classes) VALUES (?, ?, ?, ?, ?)'
    ).run('Test Racer', 'Test', 'Racer', new Date().toISOString(), JSON.stringify(['GT12', 'Old Class']));

    assert.equal(applyDataMigration(migrationDb, liveSystemMigration), true);
    assert.equal(applyDataMigration(migrationDb, liveSystemMigration), false);

    const classNames = migrationDb.prepare('SELECT name FROM classes').all().map(row => row.name);
    const migratedRegistration = JSON.parse(
        migrationDb.prepare('SELECT classes FROM registrations WHERE name = ?').get('Test Racer').classes
    );
    const newDriver = migrationDb.prepare(
        'SELECT firstName, lastName FROM drivers WHERE firstName = ? AND lastName = ?'
    ).get('CD', 'Washington');
    const migrationCount = migrationDb.prepare('SELECT COUNT(*) AS count FROM data_migrations').get().count;
    migrationDb.close();

    assert.ok(classNames.includes('Gt12'));
    assert.ok(classNames.includes('1/12 17.5'));
    assert.ok(classNames.includes('Wgtr'));
    assert.ok(!classNames.includes('GT12'));
    assert.deepEqual(migratedRegistration, ['Gt12']);
    assert.deepEqual(newDriver, { firstName: 'CD', lastName: 'Washington' });
    assert.equal(migrationCount, 1);
});

test('creates, updates, and searches a driver by nickname', async () => {
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
        const loginResponse = await fetch(`${baseUrl}/admin/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: 'admin', password: 'admin' }),
        });
        const cookie = loginResponse.headers.get('set-cookie').split(';')[0];

        const createResponse = await fetch(`${baseUrl}/drivers`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: cookie },
            body: JSON.stringify({ firstName: 'Casey', lastName: 'Racer', nickname: 'Quick' }),
        });
        assert.equal(createResponse.status, 200);

        const initialMatches = await fetch(`${baseUrl}/drivers?name=quick`).then(response => response.json());
        assert.equal(initialMatches.length, 1);
        assert.equal(initialMatches[0].nickname, 'Quick');

        const updateResponse = await fetch(`${baseUrl}/drivers`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', Cookie: cookie },
            body: JSON.stringify({ firstName: 'Casey', lastName: 'Racer', nickname: 'Rocket' }),
        });
        assert.equal(updateResponse.status, 200);

        const updatedMatches = await fetch(`${baseUrl}/drivers?name=rocket`).then(response => response.json());
        assert.equal(updatedMatches.length, 1);
        assert.deepEqual(updatedMatches[0], { firstName: 'Casey', lastName: 'Racer', nickname: 'Rocket' });
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
});

test('rejects public signup without changing registrations', async () => {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
        const before = await fetch(`${baseUrl}/registrations`).then(response => response.json());
        const response = await fetch(`${baseUrl}/register`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ firstName: 'Public', lastName: 'Racer', classes: ['Novice'] }),
        });
        assert.equal(response.status, 410);
        const after = await fetch(`${baseUrl}/registrations`).then(result => result.json());
        assert.deepEqual(after, before);
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
});

test('replaces one track class group without changing Mini-Z', () => {
    replaceClassesForType('Mini-Z', ['Full Speed']);
    replaceClassesForType('On Road', ['Gt12', 'Lmh 25.5']);
    replaceClassesForType('On Road', ['Formula 1']);

    const verificationDb = new Database(process.env.SQLITE_DB_FILE, { readonly: true });
    const classes = verificationDb.prepare('SELECT name, type FROM classes ORDER BY type, name').all();
    verificationDb.close();

    assert.deepEqual(classes, [
        { name: 'Full Speed', type: 'Mini-Z' },
        { name: 'Formula 1', type: 'On Road' },
    ]);
});

test('normalizes names for case-insensitive database matching', () => {
    assert.equal(normalizeMatchText('  Eugène   Bertman '), 'eugene bertman');
});

test('grounds a reversed handwritten name in the existing driver list', () => {
    const raceClasses = [
        { name: '17.5 Buggy', type: 'Off Road' },
        { name: 'Mod Buggy', type: 'Off Road' },
    ];
    const drivers = [{ firstName: 'Brian', lastName: 'Shuma' }];
    const extraction = {
        rows: [{
            rowNumber: 3,
            rawName: 'Shuma Bran',
            firstName: 'Shuma',
            lastName: 'Bran',
            nameConfidence: 0.7,
            crossedOut: false,
            classSelections: [
                { className: '17.5 Buggy', selected: true, crossedOut: false, confidence: 0.95 },
                { className: 'Mod Buggy', selected: false, crossedOut: false, confidence: 0.9 },
            ],
            notes: '',
        }],
    };

    const [row] = prepareSheetRows(extraction, raceClasses, drivers);
    assert.equal(row.firstName, 'Brian');
    assert.equal(row.lastName, 'Shuma');
    assert.equal(row.isNewDriver, false);
    assert.deepEqual(row.classes, ['17.5 Buggy']);
});

test('grounds a handwritten nickname in the existing driver list', () => {
    const [row] = prepareSheetRows({
        rows: [{
            rowNumber: 2,
            rawName: 'Rocket Shuma',
            firstName: 'Rocket',
            lastName: 'Shuma',
            nameConfidence: 0.8,
            crossedOut: false,
            classSelections: [
                { className: '17.5 Buggy', selected: true, crossedOut: false, confidence: 0.95 },
            ],
            notes: '',
        }],
    }, [{ name: '17.5 Buggy', type: 'Off Road' }], [{
        firstName: 'Brian',
        lastName: 'Shuma',
        nickname: 'Rocket',
    }]);

    assert.equal(row.firstName, 'Brian');
    assert.equal(row.lastName, 'Shuma');
    assert.equal(row.existingDriver.nickname, 'Rocket');
    assert.equal(row.isNewDriver, false);
});

test('keeps an unmatched handwritten name as a provisional new driver', () => {
    const [row] = prepareSheetRows({
        rows: [{
            rowNumber: 1,
            rawName: 'Taylor Racer',
            firstName: 'Taylor',
            lastName: 'Racer',
            nameConfidence: 0.9,
            crossedOut: false,
            classSelections: [{ className: 'Novice', selected: true, crossedOut: false, confidence: 0.9 }],
            notes: '',
        }],
    }, [{ name: 'Novice', type: 'Oval' }], [{ firstName: 'Brian', lastName: 'Shuma' }]);

    assert.equal(row.isNewDriver, true);
    assert.equal(row.existingDriver, null);
});

test('uses handwritten evidence when the model substitutes a different known driver', () => {
    const [row] = prepareSheetRows({ rows: [{
        rawName: 'Brian Shuma', firstName: 'Taylor', lastName: 'Racer', nameConfidence: 0.95,
        classSelections: [{ className: 'Stock', selected: true, crossedOut: false, confidence: 0.9 }],
    }] }, [{ name: 'Stock' }], [
        { firstName: 'Brian', lastName: 'Shuma' },
        { firstName: 'Taylor', lastName: 'Racer' },
    ]);
    assert.equal(row.firstName, 'Brian');
    assert.equal(row.lastName, 'Shuma');
    assert.equal(row.existingDriver.firstName, 'Brian');
});

test('does not automatically choose between drivers sharing a handwritten nickname', () => {
    const [row] = prepareSheetRows({ rows: [{
        rawName: 'Rocket', firstName: 'Brian', lastName: 'Shuma', nameConfidence: 0.8,
        classSelections: [],
    }] }, [{ name: 'Stock' }], [
        { firstName: 'Brian', lastName: 'Shuma', nickname: 'Rocket' },
        { firstName: 'Taylor', lastName: 'Racer', nickname: 'Rocket' },
    ]);
    assert.equal(row.existingDriver, null);
    assert.ok(row.warnings.includes('Confirm the driver match'));
});

test('flags uncertain blank cells and missing confidence for review', () => {
    const [row] = prepareSheetRows({ rows: [{
        rawName: 'Taylor Racer', firstName: 'Taylor', lastName: 'Racer',
        classSelections: [
            { className: 'Stock', selected: false, crossedOut: false, confidence: 0.4 },
            { className: 'Novice', selected: true, crossedOut: false },
        ],
    }] }, [{ name: 'Stock' }, { name: 'Novice' }], []);
    assert.deepEqual(row.classes, ['Novice']);
    assert.ok(row.warnings.includes('Check race marks: Stock, Novice'));
    assert.ok(row.warnings.includes('Check the handwritten name'));
});

test('uses the latest Astra for sheet analysis and preserves model and detail overrides', () => {
    const previousModel = process.env.OPENAI_VISION_MODEL;
    const previousDetail = process.env.OPENAI_VISION_DETAIL;
    const previousTier = process.env.OPENAI_SERVICE_TIER;
    const options = {
        imageBuffer: Buffer.from('test-image'), mimeType: 'image/jpeg', trackName: 'Oval',
        raceClasses: [{ name: 'Stock' }, { name: 'Novice' }], drivers: [],
    };
    try {
        delete process.env.OPENAI_VISION_MODEL;
        delete process.env.OPENAI_VISION_DETAIL;
        delete process.env.OPENAI_SERVICE_TIER;
        const request = buildSheetAnalysisRequest(options);
        assert.equal(request.model, 'gpt-6.3-astra');
        assert.deepEqual(request.reasoning, { effort: 'high' });
        assert.equal(request.service_tier, 'default');
        assert.equal(request.input[0].content[1].detail, 'auto');
        assert.equal(request.input[0].content[1].image_url, 'data:image/jpeg;base64,dGVzdC1pbWFnZQ==');
        assert.equal(request.store, false);
        for (const model of ['gpt-6.3-astra', 'gpt-6.2-astra']) {
            process.env.OPENAI_VISION_MODEL = model;
            const overrideRequest = buildSheetAnalysisRequest(options);
            assert.equal(overrideRequest.model, model);
            assert.deepEqual(overrideRequest.reasoning, { effort: 'high' });
            assert.equal(overrideRequest.input[0].content[1].detail, 'auto');
        }
        process.env.OPENAI_VISION_MODEL = 'gpt-6-astra';
        assert.deepEqual(buildSheetAnalysisRequest(options).reasoning, { effort: 'high' });
        assert.equal(buildSheetAnalysisRequest(options).input[0].content[1].detail, 'original');
        for (const model of ['gpt-5.6-terra', 'gpt-5.6-sol', 'gpt-5.6-luna']) {
            process.env.OPENAI_VISION_MODEL = model;
            assert.equal(buildSheetAnalysisRequest(options).input[0].content[1].detail, 'original');
        }
        process.env.OPENAI_VISION_MODEL = 'gpt-4.1';
        assert.equal(buildSheetAnalysisRequest(options).reasoning, undefined);
        assert.equal(buildSheetAnalysisRequest(options).input[0].content[1].detail, 'high');
        process.env.OPENAI_SERVICE_TIER = 'fast';
        assert.equal(buildSheetAnalysisRequest(options).service_tier, 'fast');
        process.env.OPENAI_VISION_DETAIL = 'low';
        assert.equal(buildSheetAnalysisRequest(options).input[0].content[1].detail, 'low');
    } finally {
        if (previousModel === undefined) delete process.env.OPENAI_VISION_MODEL;
        else process.env.OPENAI_VISION_MODEL = previousModel;
        if (previousDetail === undefined) delete process.env.OPENAI_VISION_DETAIL;
        else process.env.OPENAI_VISION_DETAIL = previousDetail;
        if (previousTier === undefined) delete process.env.OPENAI_SERVICE_TIER;
        else process.env.OPENAI_SERVICE_TIER = previousTier;
    }
});

test('constrains GPT race-class output to the selected track classes', () => {
    const schema = buildSheetExtractionSchema(['Novice', 'Stock'], 'Oval');
    const classNameSchema = schema.properties.rows.items.properties
        .classSelections.items.properties.className;
    const classSelectionRequired = schema.properties.rows.items.properties
        .classSelections.items.required;

    assert.deepEqual(classNameSchema.enum, ['Novice', 'Stock']);
    assert.ok(classSelectionRequired.includes('crossedOut'));
    assert.ok(schema.properties.rows.items.required.includes('crossedOut'));
    assert.deepEqual(schema.properties.trackName.enum, ['Oval']);
});

test('excludes a scratched-out row and removes scratched-out race marks by default', () => {
    const [row] = prepareSheetRows({
        rows: [{
            rowNumber: 4,
            rawName: 'Taylor Racer',
            firstName: 'Taylor',
            lastName: 'Racer',
            nameConfidence: 0.95,
            crossedOut: true,
            classSelections: [
                { className: 'Novice', selected: true, crossedOut: true, confidence: 0.9 },
                { className: 'Stock', selected: true, crossedOut: false, confidence: 0.95 },
            ],
            notes: 'The row has a line through it',
        }],
    }, [
        { name: 'Novice', type: 'Oval' },
        { name: 'Stock', type: 'Oval' },
    ], []);

    assert.equal(row.crossedOut, true);
    assert.equal(row.included, false);
    assert.deepEqual(row.crossedOutClasses, ['Novice']);
    assert.deepEqual(row.classes, ['Stock']);
    assert.ok(row.warnings.includes('Racer row appears crossed out'));
});

test('expires old registrations after restore and before reads or repeat imports', async () => {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const verificationDb = new Database(process.env.SQLITE_DB_FILE);
    const expiredAt = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
    const currentAt = new Date().toISOString();
    const staleRegistration = {
        firstName: 'Reset', lastName: 'Racer', registeredAt: expiredAt, classes: ['Reset Stock'],
    };
    const insertStale = () => verificationDb.prepare(
        'INSERT INTO registrations (name, firstName, lastName, registeredAt, classes) VALUES (?, ?, ?, ?, ?)'
    ).run('Reset Racer', 'Reset', 'Racer', expiredAt, JSON.stringify(['Reset Stock']));

    try {
        const loginResponse = await fetch(`${baseUrl}/admin/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: 'admin', password: 'admin' }),
        });
        const headers = {
            'Content-Type': 'application/json',
            Cookie: loginResponse.headers.get('set-cookie').split(';')[0],
        };
        const restoreResponse = await fetch(`${baseUrl}/restore`, {
            method: 'POST', headers,
            body: JSON.stringify({
                classes: [
                    { name: 'Reset Stock', type: 'Reset Track' },
                    { name: 'Reset Mod', type: 'Reset Track' },
                ],
                trackTypes: [{ name: 'Reset Track', enabled: true }],
                drivers: [{ firstName: 'Reset', lastName: 'Racer', nickname: 'Quick' }],
                registrations: {
                    'Reset Racer': staleRegistration,
                    'Current Racer': {
                        firstName: 'Current', lastName: 'Racer', registeredAt: currentAt, classes: ['Reset Stock'],
                    },
                },
            }),
        });
        assert.equal(restoreResponse.status, 200);
        assert.deepEqual(
            verificationDb.prepare('SELECT name FROM registrations').all(),
            [{ name: 'Current Racer' }]
        );
        assert.equal(verificationDb.prepare('SELECT nickname FROM drivers').get().nickname, 'Quick');
        assert.equal(verificationDb.prepare('SELECT COUNT(*) AS count FROM classes').get().count, 2);
        assert.equal(verificationDb.prepare('SELECT name FROM track').get().name, 'Reset Track');
        assert.ok(verificationDb.prepare("SELECT 1 FROM users WHERE username = 'admin'").get());

        insertStale();
        const registrations = await fetch(`${baseUrl}/registrations`).then(response => response.json());
        assert.deepEqual(Object.keys(registrations), ['Current Racer']);
        assert.equal(registrations['Current Racer'].registeredAt, currentAt);

        insertStale();
        const importResponse = await fetch(`${baseUrl}/admin/sheet-import/commit`, {
            method: 'POST', headers,
            body: JSON.stringify({
                trackName: 'Reset Track',
                rows: [{ firstName: 'Reset', lastName: 'Racer', classes: ['Reset Mod'] }],
            }),
        });
        assert.equal(importResponse.status, 200);
        const imported = verificationDb.prepare('SELECT classes, registeredAt FROM registrations WHERE name = ?')
            .get('Reset Racer');
        assert.deepEqual(JSON.parse(imported.classes), ['Reset Mod']);
        assert.notEqual(imported.registeredAt, expiredAt);

        const settings = await fetch(`${baseUrl}/registration-settings`).then(response => response.json());
        assert.deepEqual(settings, { resetTimeZone: 'America/Chicago' });
    } finally {
        verificationDb.close();
        await new Promise(resolve => server.close(resolve));
    }
});

test('edits an existing registration without recreating it or changing driver details', async (t) => {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const verificationDb = new Database(process.env.SQLITE_DB_FILE);
    const registeredAt = new Date().toISOString();
    const insertRegistration = verificationDb.prepare(
        'INSERT OR REPLACE INTO registrations (name, firstName, lastName, registeredAt, classes) VALUES (?, ?, ?, ?, ?)'
    );
    const originalClasses = ['Edit Stock', 'Edit Legacy'];
    const readRegistration = name => verificationDb.prepare(
        'SELECT name, firstName, lastName, registeredAt, classes FROM registrations WHERE name = ?'
    ).get(name);
    const put = (name, body, headers = {}) => fetch(`${baseUrl}/registrations/${encodeURIComponent(name)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
    });

    try {
        verificationDb.prepare('INSERT OR REPLACE INTO classes (name, type) VALUES (?, ?)')
            .run('Edit Stock', 'Edit On Road');
        verificationDb.prepare('INSERT OR REPLACE INTO classes (name, type) VALUES (?, ?)')
            .run('Edit Mod', 'Edit Off Road');
        verificationDb.prepare('INSERT OR REPLACE INTO drivers (firstName, lastName, nickname) VALUES (?, ?, ?)')
            .run('Edit', 'Racer', 'Fast');
        insertRegistration.run('Edit Racer', 'Edit', 'Racer', registeredAt, JSON.stringify(originalClasses));
        insertRegistration.run('Unchanged Racer', 'Unchanged', 'Racer', registeredAt, JSON.stringify(['Edit Stock']));
        const originalRegistration = readRegistration('Edit Racer');
        const unrelatedRegistration = readRegistration('Unchanged Racer');
        const originalDrivers = verificationDb.prepare('SELECT * FROM drivers ORDER BY lastName, firstName').all();

        const loginResponse = await fetch(`${baseUrl}/admin/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: 'admin', password: 'admin' }),
        });
        const headers = { Cookie: loginResponse.headers.get('set-cookie').split(';')[0] };

        await t.test('requires authentication before changing registrations', async () => {
            const response = await put('Edit Racer', { classes: ['Edit Mod'] });
            assert.equal(response.status, 401);
            assert.deepEqual(readRegistration('Edit Racer'), originalRegistration);
        });

        await t.test('rejects empty, malformed, and unknown class selections without writes', async () => {
            for (const body of [
                {}, { classes: [] }, { classes: 'Edit Mod' }, { classes: null },
                { classes: ['Edit Mod', null] }, { classes: [3] }, { classes: [''] },
                { classes: ['  '] }, { classes: ['Unknown Class'] },
                { classes: ['Edit Stock', 'Unknown Class'] },
            ]) {
                const response = await put('Edit Racer', body, headers);
                assert.equal(response.status, 400, JSON.stringify(body));
                assert.deepEqual(readRegistration('Edit Racer'), originalRegistration);
            }
        });

        await t.test('replaces cross-track selections, deduplicates, and preserves registration metadata', async () => {
            const response = await put('Edit Racer', { classes: ['Edit Mod', 'Edit Mod'] }, headers);
            assert.equal(response.status, 200);
            assert.deepEqual(await response.json(), {
                success: true,
                registration: {
                    name: 'Edit Racer', firstName: 'Edit', lastName: 'Racer', registeredAt, classes: ['Edit Mod'],
                },
            });
            assert.deepEqual(readRegistration('Edit Racer'), { ...originalRegistration, classes: '["Edit Mod"]' });
            assert.deepEqual(readRegistration('Unchanged Racer'), unrelatedRegistration);
            assert.deepEqual(verificationDb.prepare('SELECT * FROM drivers ORDER BY lastName, firstName').all(), originalDrivers);
            const csvResponse = await fetch(`${baseUrl}/download/${encodeURIComponent('Edit Off Road')}`, { headers });
            assert.equal(csvResponse.status, 200);
            assert.equal(await csvResponse.text(), 'FirstName,LastName,ClassName,IsPaid\n"Edit","Racer","Edit Mod","True"');
            const allCsv = await fetch(`${baseUrl}/download`, { headers }).then(result => result.text());
            assert.ok(!allCsv.includes('"Edit","Racer","Edit Stock"'));
        });

        await t.test('can retain or remove an existing class that is no longer configured', async () => {
            insertRegistration.run('Legacy Racer', 'Legacy', 'Racer', registeredAt, JSON.stringify(['Edit Legacy']));
            const retain = await put('Legacy Racer', { classes: ['Edit Legacy', 'Edit Mod'] }, headers);
            assert.equal(retain.status, 200);
            assert.deepEqual(JSON.parse(readRegistration('Legacy Racer').classes), ['Edit Legacy', 'Edit Mod']);
            const remove = await put('Legacy Racer', { classes: ['Edit Stock'] }, headers);
            assert.equal(remove.status, 200);
            assert.deepEqual(JSON.parse(readRegistration('Legacy Racer').classes), ['Edit Stock']);
            const addBack = await put('Legacy Racer', { classes: ['Edit Legacy'] }, headers);
            assert.equal(addBack.status, 400);
            assert.deepEqual(JSON.parse(readRegistration('Legacy Racer').classes), ['Edit Stock']);
        });

        await t.test('does not recreate a missing or expired registration', async () => {
            for (const name of ['Missing Racer', '__proto__', 'constructor']) {
                const missing = await put(name, { classes: ['Edit Mod'] }, headers);
                assert.equal(missing.status, 404, name);
                assert.equal(readRegistration(name), undefined);
            }
            insertRegistration.run('Expired Racer', 'Expired', 'Racer',
                new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(), '["Edit Stock"]');
            const expired = await put('Expired Racer', { classes: ['Edit Mod'] }, headers);
            assert.equal(expired.status, 404);
            assert.equal(readRegistration('Expired Racer'), undefined);
        });

        await t.test('decodes percent signs and slashes in a registration name only once', async () => {
            const name = 'Percent %2F / Racer';
            insertRegistration.run(name, 'Percent', '%2F / Racer', registeredAt, '["Edit Stock"]');
            const response = await put(name, { classes: ['Edit Mod'] }, headers);
            assert.equal(response.status, 200);
            assert.equal((await response.json()).registration.name, name);
            assert.deepEqual(JSON.parse(readRegistration(name).classes), ['Edit Mod']);
        });

        await t.test('allows an authenticated non-administrator to edit race selections', async () => {
            verificationDb.prepare('INSERT OR REPLACE INTO users (username, password, role) VALUES (?, ?, ?)')
                .run('registration-editor', bcrypt.hashSync('test-password', 4), 'user');
            const staffLogin = await fetch(`${baseUrl}/admin/login`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ username: 'registration-editor', password: 'test-password' }),
            });
            assert.equal(staffLogin.status, 200);
            const response = await put('Edit Racer', { classes: ['Edit Stock'] }, {
                Cookie: staffLogin.headers.get('set-cookie').split(';')[0],
            });
            assert.equal(response.status, 200);
            assert.deepEqual(JSON.parse(readRegistration('Edit Racer').classes), ['Edit Stock']);
            assert.equal(readRegistration('Edit Racer').registeredAt, registeredAt);
        });
    } finally {
        verificationDb.close();
        await new Promise(resolve => server.close(resolve));
    }
});

test('manually creates registrations for new and existing drivers', async (t) => {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const verificationDb = new Database(process.env.SQLITE_DB_FILE);
    const post = (body, headers = {}) => fetch(`${baseUrl}/registrations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
    });
    const readRegistration = name => verificationDb.prepare('SELECT * FROM registrations WHERE name = ?').get(name);
    const readDriver = (firstName, lastName) => verificationDb.prepare(
        'SELECT * FROM drivers WHERE firstName = ? AND lastName = ?'
    ).get(firstName, lastName);
    const snapshot = () => ({
        registrations: verificationDb.prepare('SELECT * FROM registrations ORDER BY name').all(),
        drivers: verificationDb.prepare('SELECT * FROM drivers ORDER BY lastName, firstName').all(),
    });
    const payload = { firstName: 'Manual', lastName: 'Racer', classes: ['Manual Stock'] };

    try {
        const insertClass = verificationDb.prepare('INSERT OR REPLACE INTO classes (name, type) VALUES (?, ?)');
        insertClass.run('Manual Stock', 'Manual On Road');
        insertClass.run('Manual Mod', 'Manual Off Road');
        await fetch(`${baseUrl}/registrations`);
        const loginResponse = await fetch(`${baseUrl}/admin/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: 'admin', password: 'admin' }),
        });
        const headers = { Cookie: loginResponse.headers.get('set-cookie').split(';')[0] };

        await t.test('rejects unauthenticated creation before writing any data', async () => {
            const before = snapshot();
            const response = await post(payload);
            assert.equal(response.status, 401);
            assert.deepEqual(snapshot(), before);
        });

        await t.test('rejects invalid names and selections without partially adding a driver', async () => {
            const before = snapshot();
            for (const invalid of [
                {}, { ...payload, firstName: '' }, { ...payload, lastName: '  ' },
                { ...payload, firstName: 12 }, { ...payload, lastName: ['Racer'] },
                { ...payload, firstName: 'x'.repeat(81) }, { ...payload, lastName: 'x'.repeat(81) },
                { ...payload, classes: [] }, { ...payload, classes: null },
                { ...payload, classes: 'Manual Stock' }, { ...payload, classes: [false] },
                { ...payload, classes: [''] }, { ...payload, classes: ['  '] },
                { ...payload, classes: ['Unconfigured Class'] },
                { ...payload, classes: ['Manual Stock', 'Unconfigured Class'] },
            ]) {
                const response = await post(invalid, headers);
                assert.equal(response.status, 400, JSON.stringify(invalid));
                assert.deepEqual(snapshot(), before);
            }
        });

        await t.test('creates a new driver, normalizes spaces, and exports deduplicated races across tracks', async () => {
            const before = snapshot();
            const earliest = Date.now();
            const response = await post({
                firstName: '  New   First  ', lastName: '  Manual   Racer ',
                classes: ['Manual Stock', 'Manual Mod', 'Manual Stock'],
            }, headers);
            assert.equal(response.status, 201);
            const { success, registration } = await response.json();
            assert.equal(success, true);
            assert.deepEqual(registration, {
                name: 'New First Manual Racer', firstName: 'New First', lastName: 'Manual Racer',
                registeredAt: registration.registeredAt, classes: ['Manual Stock', 'Manual Mod'],
            });
            assert.ok(Date.parse(registration.registeredAt) >= earliest);
            assert.ok(Date.parse(registration.registeredAt) <= Date.now());
            assert.deepEqual(readDriver('New First', 'Manual Racer'), {
                firstName: 'New First', lastName: 'Manual Racer', nickname: '',
            });
            for (const row of before.registrations) assert.deepEqual(readRegistration(row.name), row);
            for (const row of before.drivers) assert.deepEqual(readDriver(row.firstName, row.lastName), row);
            for (const [track, raceClass] of [['Manual On Road', 'Manual Stock'], ['Manual Off Road', 'Manual Mod']]) {
                const csv = await fetch(`${baseUrl}/download/${encodeURIComponent(track)}`, { headers })
                    .then(result => result.text());
                assert.equal(csv, `FirstName,LastName,ClassName,IsPaid\n"New First","Manual Racer","${raceClass}","True"`);
            }
        });

        await t.test('uses canonical roster spelling while preserving an existing nickname', async () => {
            verificationDb.prepare('INSERT INTO drivers (firstName, lastName, nickname) VALUES (?, ?, ?)')
                .run('José', 'Rácer', 'Quick');
            const beforeDrivers = snapshot().drivers;
            const response = await post({ firstName: '  JOSE ', lastName: ' RACER ', classes: ['Manual Mod'] }, headers);
            assert.equal(response.status, 201);
            const { registration } = await response.json();
            assert.equal(registration.name, 'José Rácer');
            assert.equal(registration.firstName, 'José');
            assert.equal(registration.lastName, 'Rácer');
            assert.deepEqual(snapshot().drivers, beforeDrivers);
            assert.equal(readDriver('José', 'Rácer').nickname, 'Quick');
        });

        await t.test('prefers the explicitly selected accented driver over another folded-name match', async () => {
            const insertDriver = verificationDb.prepare('INSERT INTO drivers (firstName, lastName, nickname) VALUES (?, ?, ?)');
            insertDriver.run('Andre', 'Known', 'Plain');
            insertDriver.run('André', 'Known', 'Accented');
            const response = await post({ firstName: 'ANDRÉ', lastName: 'Known', classes: ['Manual Stock'] }, headers);
            assert.equal(response.status, 201);
            assert.equal((await response.json()).registration.name, 'André Known');
            assert.equal(readDriver('André', 'Known').nickname, 'Accented');
            assert.equal(readDriver('Andre', 'Known').nickname, 'Plain');
        });

        await t.test('rejects duplicate registrations without changing races, timestamps, or the roster', async () => {
            verificationDb.prepare(
                'INSERT INTO registrations (name, firstName, lastName, registeredAt, classes) VALUES (?, ?, ?, ?, ?)'
            ).run('No Roster Racer', 'No Roster', 'Racer', new Date().toISOString(), '["Manual Stock"]');
            const before = snapshot();
            for (const duplicate of [
                { firstName: 'jose', lastName: 'racer', classes: ['Manual Stock'] },
                { firstName: ' no  roster ', lastName: ' RACER ', classes: ['Manual Mod'] },
            ]) {
                const response = await post(duplicate, headers);
                assert.equal(response.status, 409);
                assert.match((await response.json()).error, /already registered.*Use Edit/);
                assert.deepEqual(snapshot(), before);
            }
        });

        await t.test('registers a prior-day driver afresh after daily expiry', async () => {
            const expiredAt = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
            verificationDb.prepare('INSERT INTO drivers (firstName, lastName, nickname) VALUES (?, ?, ?)')
                .run('Returning', 'Manual Racer', 'Speedy');
            verificationDb.prepare(
                'INSERT INTO registrations (name, firstName, lastName, registeredAt, classes) VALUES (?, ?, ?, ?, ?)'
            ).run('Returning Manual Racer', 'Returning', 'Manual Racer', expiredAt, '["Manual Stock"]');
            const response = await post({
                firstName: 'Returning', lastName: 'Manual Racer', classes: ['Manual Mod'],
            }, headers);
            assert.equal(response.status, 201);
            const stored = readRegistration('Returning Manual Racer');
            assert.notEqual(stored.registeredAt, expiredAt);
            assert.deepEqual(JSON.parse(stored.classes), ['Manual Mod']);
            assert.equal(readDriver('Returning', 'Manual Racer').nickname, 'Speedy');
        });

        await t.test('keeps explicit names distinct from reversed names, nicknames, and other writing systems', async () => {
            const insertDriver = verificationDb.prepare('INSERT INTO drivers (firstName, lastName, nickname) VALUES (?, ?, ?)');
            insertDriver.run('Alex', 'Stone', 'Fast');
            insertDriver.run('李', '王', 'Original');
            for (const [firstName, lastName] of [['Stone', 'Alex'], ['Fast', 'Stone'], ['李', '王'], ['陳', '林'], ['Percent %2F', 'Slash / Racer']]) {
                const response = await post({ firstName, lastName, classes: ['Manual Stock'] }, headers);
                assert.equal(response.status, 201, `${firstName} ${lastName}`);
                const { registration } = await response.json();
                assert.equal(registration.name, `${firstName} ${lastName}`);
                assert.deepEqual(registration.classes, ['Manual Stock']);
                assert.ok(readDriver(firstName, lastName));
            }
            assert.equal(readDriver('Alex', 'Stone').nickname, 'Fast');
            assert.equal(readDriver('李', '王').nickname, 'Original');
        });

        await t.test('rolls back a new roster entry if registration storage fails', async (subtest) => {
            subtest.mock.method(console, 'error', () => {});
            verificationDb.exec(`
                CREATE TRIGGER reject_manual_registration BEFORE INSERT ON registrations
                WHEN NEW.name = 'Rollback Racer'
                BEGIN SELECT RAISE(ABORT, 'test storage failure'); END
            `);
            const before = snapshot();
            try {
                const response = await post({ firstName: 'Rollback', lastName: 'Racer', classes: ['Manual Stock'] }, headers);
                assert.equal(response.status, 500);
                assert.deepEqual(snapshot(), before);
            } finally {
                verificationDb.exec('DROP TRIGGER reject_manual_registration');
            }
        });

        await t.test('allows signed-in staff to add registrations', async () => {
            verificationDb.prepare('INSERT INTO users (username, password, role) VALUES (?, ?, ?)')
                .run('manual-registrar', bcrypt.hashSync('test-password', 4), 'user');
            const staffLogin = await fetch(`${baseUrl}/admin/login`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ username: 'manual-registrar', password: 'test-password' }),
            });
            const response = await post({ firstName: 'Staff Added', lastName: 'Racer', classes: ['Manual Stock'] }, {
                Cookie: staffLogin.headers.get('set-cookie').split(';')[0],
            });
            assert.equal(response.status, 201);
            assert.ok(readRegistration('Staff Added Racer'));
        });
    } finally {
        verificationDb.close();
        await new Promise(resolve => server.close(resolve));
    }
});

test('renames classes while preserving registered race selections', async (t) => {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const verificationDb = new Database(process.env.SQLITE_DB_FILE);
    const registeredAt = new Date().toISOString();
    const readClasses = () => verificationDb.prepare('SELECT name, type FROM classes ORDER BY name').all();
    const readRegistration = name => verificationDb.prepare('SELECT * FROM registrations WHERE name = ?').get(name);
    const snapshot = () => ({
        classes: readClasses(),
        registrations: verificationDb.prepare('SELECT * FROM registrations ORDER BY name').all(),
        drivers: verificationDb.prepare('SELECT * FROM drivers ORDER BY firstName, lastName').all(),
        tracks: verificationDb.prepare('SELECT * FROM track ORDER BY name').all(),
    });
    const seed = () => {
        verificationDb.exec('DELETE FROM classes; DELETE FROM registrations;');
        const insertClass = verificationDb.prepare('INSERT INTO classes (name, type) VALUES (?, ?)');
        insertClass.run('Rename Stock', 'Rename On Road');
        insertClass.run('Rename Mod', 'Rename Off Road');
        insertClass.run('Keep', 'Rename Oval');
        verificationDb.prepare('INSERT OR IGNORE INTO drivers (firstName, lastName, nickname) VALUES (?, ?, ?)')
            .run('Rename', 'Racer', 'Quick');
        verificationDb.prepare('INSERT OR IGNORE INTO track (name, enabled) VALUES (?, ?)').run('Rename On Road', 1);
        const insert = verificationDb.prepare(
            'INSERT INTO registrations (name, firstName, lastName, registeredAt, classes) VALUES (?, ?, ?, ?, ?)'
        );
        insert.run('Rename Racer', 'Rename', 'Racer', registeredAt,
            JSON.stringify(['Rename Stock', 'Rename Stock', 'Rename Mod', 'Legacy']));
        insert.run('Other Racer', 'Other', 'Racer', registeredAt, '[ "Keep", "Keep" ]');
    };
    const editableClasses = () => readClasses().map(item => ({ ...item, originalName: item.name }));
    const post = (classes, headers, extra = {}) => fetch(`${baseUrl}/classes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ classes, ...extra }),
    });

    try {
        const login = await fetch(`${baseUrl}/admin/login`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: 'admin', password: 'admin' }),
        });
        const headers = { Cookie: login.headers.get('set-cookie').split(';')[0] };

        await t.test('requires authentication before saving class names', async () => {
            seed();
            const before = snapshot();
            const response = await post([{ name: 'Unauthorized', type: 'Track' }]);
            assert.equal(response.status, 401);
            assert.deepEqual(snapshot(), before);
        });

        await t.test('renames registered classes, deduplicates selections, and updates track CSVs', async () => {
            seed();
            const before = snapshot();
            const oldRegistration = readRegistration('Rename Racer');
            const payload = editableClasses().map(item => item.name === 'Rename Stock'
                ? { ...item, name: '  Renamed Stock  ' } : item);
            const response = await post(payload, headers, { expectedClasses: [...readClasses()].reverse() });
            assert.equal(response.status, 200);
            assert.deepEqual(await response.json(), { success: true, classes: payload.map(item => ({
                name: item.name.trim(), type: item.type,
            })) });
            assert.deepEqual(readRegistration('Rename Racer'), {
                ...oldRegistration, classes: JSON.stringify(['Renamed Stock', 'Rename Mod', 'Legacy']),
            });
            assert.deepEqual(readRegistration('Other Racer'), before.registrations.find(row => row.name === 'Other Racer'));
            assert.deepEqual(snapshot().drivers, before.drivers);
            assert.deepEqual(snapshot().tracks, before.tracks);
            const onRoad = await fetch(`${baseUrl}/download/${encodeURIComponent('Rename On Road')}`, { headers })
                .then(result => result.text());
            assert.equal(onRoad, 'FirstName,LastName,ClassName,IsPaid\n"Rename","Racer","Renamed Stock","True"');
            const offRoad = await fetch(`${baseUrl}/download/${encodeURIComponent('Rename Off Road')}`, { headers })
                .then(result => result.text());
            assert.ok(offRoad.includes('"Rename","Racer","Rename Mod","True"'));
        });

        await t.test('supports case-only renaming', async () => {
            seed();
            const response = await post(editableClasses().map(item => item.name === 'Rename Stock'
                ? { ...item, name: 'rename stock' } : item), headers);
            assert.equal(response.status, 200);
            assert.ok(readClasses().some(item => item.name === 'rename stock'));
            assert.deepEqual(JSON.parse(readRegistration('Rename Racer').classes),
                ['rename stock', 'Rename Mod', 'Legacy']);
        });

        await t.test('applies swaps and chained renames in one pass', async () => {
            for (const nextMod of ['Rename Stock', 'New Mod']) {
                seed();
                const response = await post(editableClasses().map(item => {
                    if (item.name === 'Rename Stock') return { ...item, name: 'Rename Mod' };
                    if (item.name === 'Rename Mod') return { ...item, name: nextMod };
                    return item;
                }), headers);
                assert.equal(response.status, 200);
                assert.deepEqual(JSON.parse(readRegistration('Rename Racer').classes),
                    ['Rename Mod', nextMod, 'Legacy']);
            }
        });

        await t.test('rejects blank, duplicate, and malformed class edits without writes', async () => {
            seed();
            const before = snapshot();
            for (const classes of [
                null, {}, [null], ['Wrong'], [{ name: '' }], [{ name: '  ' }], [{ name: 3 }],
                [{ name: 'Valid', type: null }], [{ name: 'Valid', type: {} }],
                [{ name: 'Duplicate' }, { name: 'duplicate' }],
                [{ name: 'Valid', originalName: '' }], [{ name: 'Valid', originalName: null }],
                [{ name: 'First', originalName: 'Rename Stock' }, { name: 'Second', originalName: 'Rename Stock' }],
            ]) {
                const response = await post(classes, headers);
                assert.equal(response.status, 400, JSON.stringify(classes));
                assert.deepEqual(snapshot(), before);
            }
        });

        await t.test('rejects stale original names without replacing the class list', async () => {
            seed();
            const before = snapshot();
            const response = await post([{ name: 'Renamed', type: 'Track', originalName: 'Removed Class' }], headers);
            assert.equal(response.status, 409);
            assert.deepEqual(snapshot(), before);
        });

        await t.test('does not overwrite a class added or changed by another device', async () => {
            seed();
            const expectedClasses = readClasses();
            const payload = editableClasses().map(item => item.name === 'Rename Stock'
                ? { ...item, name: 'Renamed Stock' } : item);
            verificationDb.prepare('INSERT INTO classes (name, type) VALUES (?, ?)').run('Remote Added', 'Remote Track');
            const before = snapshot();
            const response = await post(payload, headers, { expectedClasses });
            assert.equal(response.status, 409);
            assert.equal((await response.json()).error,
                'Classes changed on another device. Close and reopen Edit Classes, then try again.');
            assert.deepEqual(snapshot(), before);
            const malformed = await post(payload, headers, { expectedClasses: [{ name: 'Rename Stock' }] });
            assert.equal(malformed.status, 400);
            assert.deepEqual(snapshot(), before);
        });

        await t.test('does not reuse another current class name by silently removing its source', async () => {
            seed();
            const before = snapshot();
            const response = await post(editableClasses().filter(item => item.name !== 'Rename Mod')
                .map(item => item.name === 'Rename Stock' ? { ...item, name: 'Rename Mod' } : item), headers);
            assert.equal(response.status, 400);
            assert.deepEqual(snapshot(), before);
        });

        await t.test('does not merge a renamed class with legacy registration selections', async () => {
            seed();
            const before = snapshot();
            const response = await post(editableClasses().map(item => item.name === 'Rename Stock'
                ? { ...item, name: 'Legacy' } : item), headers);
            assert.equal(response.status, 409);
            assert.deepEqual(snapshot(), before);
        });

        await t.test('keeps old callers and adding or removing classes compatible', async () => {
            seed();
            const before = snapshot();
            const payload = readClasses().filter(item => item.name !== 'Rename Stock');
            payload.push({ name: 'New Class', type: 'New Track' });
            const response = await post(payload, headers);
            assert.equal(response.status, 200);
            assert.deepEqual(readClasses(), [...payload].sort((a, b) => a.name.localeCompare(b.name)));
            assert.deepEqual(snapshot().registrations, before.registrations);
        });

        await t.test('rolls back both registration and class changes on storage failure', async (st) => {
            seed();
            st.mock.method(console, 'error', () => {});
            verificationDb.exec(`
                CREATE TRIGGER reject_class_rename BEFORE INSERT ON classes
                WHEN NEW.name = 'Renamed Stock'
                BEGIN SELECT RAISE(ABORT, 'test rename storage failure'); END
            `);
            const before = snapshot();
            try {
                const response = await post(editableClasses().map(item => item.name === 'Rename Stock'
                    ? { ...item, name: 'Renamed Stock' } : item), headers);
                assert.equal(response.status, 500);
                assert.deepEqual(snapshot(), before);
            } finally {
                verificationDb.exec('DROP TRIGGER reject_class_rename');
            }
        });

        await t.test('allows signed-in staff to rename classes', async () => {
            seed();
            verificationDb.prepare('INSERT INTO users (username, password, role) VALUES (?, ?, ?)')
                .run('class-editor', bcrypt.hashSync('test-password', 4), 'user');
            const login = await fetch(`${baseUrl}/admin/login`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ username: 'class-editor', password: 'test-password' }),
            });
            const staffHeaders = { Cookie: login.headers.get('set-cookie').split(';')[0] };
            const response = await post(editableClasses().map(item => item.name === 'Rename Stock'
                ? { ...item, name: 'Renamed Stock' } : item), staffHeaders);
            assert.equal(response.status, 200);
            assert.ok(readClasses().some(item => item.name === 'Renamed Stock'));
        });
    } finally {
        verificationDb.close();
        await new Promise(resolve => server.close(resolve));
    }
});
