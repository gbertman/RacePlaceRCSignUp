const { test } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { createDailyRegistrationReset, getRegistrationDayBounds } = require('./dailyRegistrationReset');

function createTestDatabase(t) {
    const database = new Database(':memory:');
    database.exec('CREATE TABLE registrations (name TEXT PRIMARY KEY, registeredAt TEXT NOT NULL)');
    t.after(() => database.close());
    return database;
}

test('uses Chicago midnight rather than UTC midnight', () => {
    const before = getRegistrationDayBounds(new Date('2026-12-18T05:59:59.999Z'));
    assert.equal(before.start.toISOString(), '2026-12-17T06:00:00.000Z');
    assert.equal(before.next.toISOString(), '2026-12-18T06:00:00.000Z');

    const after = getRegistrationDayBounds(new Date('2026-12-18T06:00:00.000Z'));
    assert.equal(after.start.toISOString(), '2026-12-18T06:00:00.000Z');
    assert.equal(after.next.toISOString(), '2026-12-19T06:00:00.000Z');
});

test('finds local midnight across spring and fall daylight-saving changes', () => {
    const spring = getRegistrationDayBounds(new Date('2026-03-08T18:00:00.000Z'));
    assert.equal(spring.start.toISOString(), '2026-03-08T06:00:00.000Z');
    assert.equal(spring.next.toISOString(), '2026-03-09T05:00:00.000Z');
    assert.equal(spring.next - spring.start, 23 * 60 * 60 * 1000);

    const fall = getRegistrationDayBounds(new Date('2026-11-01T18:00:00.000Z'));
    assert.equal(fall.start.toISOString(), '2026-11-01T05:00:00.000Z');
    assert.equal(fall.next.toISOString(), '2026-11-02T06:00:00.000Z');
    assert.equal(fall.next - fall.start, 25 * 60 * 60 * 1000);
});

test('supports configured timezones and rejects invalid ones', (t) => {
    const bounds = getRegistrationDayBounds(new Date('2026-12-17T12:00:00.000Z'), 'America/New_York');
    assert.equal(bounds.start.toISOString(), '2026-12-17T05:00:00.000Z');
    const database = createTestDatabase(t);
    assert.throws(() => createDailyRegistrationReset({ database, timeZone: 'Invalid/Timezone' }), RangeError);
});

test('expires missed days on startup while keeping new-day registrations', (t) => {
    const database = createTestDatabase(t);
    const insert = database.prepare('INSERT INTO registrations (name, registeredAt) VALUES (?, ?)');
    insert.run('Missed Day', '2026-12-15T20:00:00.000Z');
    insert.run('Last Night', '2026-12-18T05:59:59.999Z');
    insert.run('Midnight Racer', '2026-12-18T06:00:00.000Z');
    insert.run('Today Racer', '2026-12-18T06:01:00.000Z');
    let notifications = 0;
    const reset = createDailyRegistrationReset({
        database,
        now: () => new Date('2026-12-18T06:02:00.000Z'),
        onReset: () => { notifications += 1; },
    });
    t.after(() => reset.stop());
    reset.start();

    assert.deepEqual(database.prepare('SELECT name FROM registrations ORDER BY name').all(), [
        { name: 'Midnight Racer' }, { name: 'Today Racer' },
    ]);
    assert.equal(notifications, 1);
    assert.equal(reset.check(), 0);
    assert.equal(notifications, 1);

    // A restored backup can contain old rows even after today's first check.
    insert.run('Restored Racer', '2026-12-16T20:00:00.000Z');
    assert.equal(reset.check(), 1);
    assert.equal(notifications, 2);
});

test('clears registrations at midnight and cancels the timer when stopped', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const database = createTestDatabase(t);
    const insert = database.prepare('INSERT INTO registrations (name, registeredAt) VALUES (?, ?)');
    insert.run('Evening Racer', '2026-12-18T05:00:00.000Z');
    let currentTime = new Date('2026-12-18T05:59:59.000Z');
    let notifications = 0;
    const reset = createDailyRegistrationReset({
        database,
        now: () => currentTime,
        onReset: () => { notifications += 1; },
    });
    t.after(() => reset.stop());
    reset.start();
    reset.start();
    t.mock.timers.tick(999);
    assert.equal(notifications, 0);

    currentTime = new Date('2026-12-18T06:00:00.000Z');
    t.mock.timers.tick(1);
    assert.equal(notifications, 1);
    assert.equal(database.prepare('SELECT COUNT(*) AS count FROM registrations').get().count, 0);

    insert.run('Next Evening Racer', '2026-12-18T20:00:00.000Z');
    reset.stop();
    currentTime = new Date('2026-12-19T06:00:00.000Z');
    t.mock.timers.tick(24 * 60 * 60 * 1000);
    assert.equal(notifications, 1);
    assert.equal(database.prepare('SELECT COUNT(*) AS count FROM registrations').get().count, 1);
});

test('a request check catches a missed midnight without a running timer', (t) => {
    const database = createTestDatabase(t);
    database.prepare('INSERT INTO registrations (name, registeredAt) VALUES (?, ?)')
        .run('Evening Racer', '2026-12-18T05:00:00.000Z');
    let currentTime = new Date('2026-12-18T05:59:59.999Z');
    const reset = createDailyRegistrationReset({ database, now: () => currentTime });
    assert.equal(reset.check(), 0);
    currentTime = new Date('2026-12-18T06:00:00.000Z');
    assert.equal(reset.check(), 1);
    assert.equal(reset.check(), 0);
});

test('invalid timestamps in restored registrations cannot bypass daily expiry', (t) => {
    const database = createTestDatabase(t);
    const insert = database.prepare('INSERT INTO registrations (name, registeredAt) VALUES (?, ?)');
    insert.run('Empty Timestamp', '');
    insert.run('Invalid Timestamp', 'not-a-date');
    insert.run('Today Racer', '2026-12-18T06:00:00.000Z');
    const reset = createDailyRegistrationReset({
        database,
        now: () => new Date('2026-12-18T07:00:00.000Z'),
    });
    assert.equal(reset.check(), 2);
    assert.deepEqual(database.prepare('SELECT name FROM registrations').all(), [{ name: 'Today Racer' }]);
});

test('retries a failed scheduled reset after one minute', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const database = createTestDatabase(t);
    database.prepare('INSERT INTO registrations (name, registeredAt) VALUES (?, ?)')
        .run('Expired Racer', '2026-12-17T20:00:00.000Z');
    const deleteExpired = database.prepare('DELETE FROM registrations WHERE julianday(registeredAt) < julianday(?)');
    let attempts = 0;
    let notifications = 0;
    const errorLog = t.mock.method(console, 'error', () => {});
    const reset = createDailyRegistrationReset({
        database: {
            prepare: () => ({
                run(...args) {
                    attempts += 1;
                    if (attempts === 1) throw new Error('Temporary database error');
                    return deleteExpired.run(...args);
                },
            }),
        },
        now: () => new Date('2026-12-18T06:00:00.000Z'),
        onReset: () => { notifications += 1; },
    });
    t.after(() => reset.stop());
    reset.start();
    assert.equal(attempts, 1);
    assert.equal(errorLog.mock.callCount(), 1);
    t.mock.timers.tick(59999);
    assert.equal(attempts, 1);
    t.mock.timers.tick(1);
    assert.equal(attempts, 2);
    assert.equal(notifications, 1);
    assert.equal(database.prepare('SELECT COUNT(*) AS count FROM registrations').get().count, 0);
});
