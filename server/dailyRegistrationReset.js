const DEFAULT_TIME_ZONE = 'America/Chicago';
const BOUNDARY_SEARCH_WINDOW_MS = 36 * 60 * 60 * 1000;

function createDayFormatter(timeZone) {
    return new Intl.DateTimeFormat('en-US', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    });
}

function getDayKey(formatter, timestamp) {
    const parts = Object.fromEntries(formatter.formatToParts(timestamp)
        .map(part => [part.type, part.value]));
    return `${parts.year}-${parts.month}-${parts.day}`;
}

function findBoundary(lower, upper, isAfterBoundary) {
    while (lower < upper) {
        const middle = lower + Math.floor((upper - lower) / 2);
        if (isAfterBoundary(middle)) {
            upper = middle;
        } else {
            lower = middle + 1;
        }
    }
    return lower;
}

function getDayBounds(date, formatter) {
    const timestamp = date.getTime();
    if (!Number.isFinite(timestamp)) throw new Error('Registration reset requires a valid date');
    const dayKey = getDayKey(formatter, timestamp);

    // Search actual local-date boundaries so daylight-saving changes do not
    // turn a local day into a fixed 24-hour timer or use the server's timezone.
    const start = findBoundary(timestamp - BOUNDARY_SEARCH_WINDOW_MS, timestamp,
        value => getDayKey(formatter, value) >= dayKey);
    const next = findBoundary(timestamp, timestamp + BOUNDARY_SEARCH_WINDOW_MS,
        value => getDayKey(formatter, value) > dayKey);
    return { start: new Date(start), next: new Date(next) };
}

function getRegistrationDayBounds(date, timeZone = DEFAULT_TIME_ZONE) {
    return getDayBounds(date, createDayFormatter(timeZone));
}

function createDailyRegistrationReset({
    database,
    timeZone = DEFAULT_TIME_ZONE,
    now = () => new Date(),
    onReset = () => {},
}) {
    // Intl validates the configured IANA timezone immediately at startup.
    const formatter = createDayFormatter(timeZone);
    const deleteExpired = database.prepare(`
        DELETE FROM registrations
        WHERE julianday(registeredAt) IS NULL OR julianday(registeredAt) < julianday(?)
    `);
    let bounds;
    let timer;
    let running = false;

    function check() {
        const date = now();
        const timestamp = date.getTime();
        if (!Number.isFinite(timestamp)) throw new Error('Registration reset requires a valid date');
        if (!bounds || timestamp < bounds.start.getTime() || timestamp >= bounds.next.getTime()) {
            bounds = getDayBounds(date, formatter);
        }
        const { changes } = deleteExpired.run(bounds.start.toISOString());
        if (changes > 0) onReset();
        return changes;
    }

    function schedule(delay) {
        if (!running) return;
        timer = setTimeout(run, delay);
        timer.unref();
    }

    function run() {
        timer = undefined;
        try {
            check();
            schedule(Math.max(1, bounds.next.getTime() - now().getTime()));
        } catch (error) {
            console.error('Unable to reset expired registrations:', error);
            schedule(60 * 1000);
        }
    }

    return {
        timeZone,
        check,
        start() {
            if (running) return;
            running = true;
            run();
        },
        stop() {
            running = false;
            clearTimeout(timer);
            timer = undefined;
        },
    };
}

module.exports = { createDailyRegistrationReset, getRegistrationDayBounds };
