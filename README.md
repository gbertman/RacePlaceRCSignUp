# RacePlaceRC Signup App

This repository contains a full-stack web application for signing up for RC racing classes. The frontend is built with React, Vite, and Mantine; the backend uses Express and SQLite.

## Features

- Register racers by scanning printed sheets, reviewing names and class selections, and importing verified results
- View registrations in the admin screen with real-time updates across connected devices
- Hover over a class's registration count in **Class Counts** to see its registered drivers alphabetically. Counts also show the tooltip on keyboard focus and touch; long lists can be scrolled.
- Add registrations manually from **Current Registrants > Add Registration** on `/admin`. The popup lets you find a saved driver or enter a new name, select races by track, and save. New drivers are saved to the driver list; drivers already registered today should use **Edit** instead.
- Change a registered driver's races from **Current Registrants → Edit** on `/admin`; check or uncheck classes by track, then select **Save Races**. Counts and CSV downloads use the saved selections. Keep at least one race, or use **Delete** to cancel the registration.
- The public home page shows On Road and Off Road race lineups from LiveRC; public web signup is disabled
- Lineups load when the page opens, when switching tracks, or when Refresh is pressed. Qualifier rounds and posted mains show races in running order with car numbers and participants. There is no background polling.
- Download the registration list as a CSV (`FirstName,LastName,ClassName,IsPaid`) named `YYYY-MM-DD Race Registrations.csv`
- Admin tools for reset, CSV download, printing, driver management, maintenance backup/restore, and class editing live on `/admin`
- Rename classes in the **Edit Classes** popup by changing their name fields. Use **Save** beside a class's **Remove** button to save only that class, or **Save Classes** at the top to save all pending changes. Existing registrations and CSV exports use the new names automatically; blank or duplicate names are rejected.
- Admins can print scan-friendly sheets per track, photograph them from a phone, verify GPT-extracted names and race marks, and import the approved racers
- Classes, tracks, drivers, users, and registrations are stored in SQLite and can be managed from the admin screens.

## Dependencies & APIs

### Backend

- **express**: handles HTTP routes
- **cors**: enables cross-origin requests from the React client
- **better-sqlite3**: stores application data in SQLite
- **openai** and **multer**: analyze photographed signup sheets without saving the uploaded image
- **socket.io**: pushes live registration and class updates to connected clients

### Frontend

- **vite**: development server and production bundler
- **react-router-dom**: client-side routing for navigation
- **@mantine/core** and **@mantine/hooks**: accessible UI components, responsive layouts, and interaction utilities
- **socket.io-client**: listens for live server updates in the admin screens

The OpenAI API is only required when GPT-assisted sheet scanning is enabled.

### GPT-assisted sheet scanning

The scan workflow uses the OpenAI Responses API with image input and Structured Outputs. Set the API key on the server before starting the application:

```powershell
$env:OPENAI_API_KEY='your-api-key'
npm start
```

The default model is `gpt-6.3-astra` with high reasoning effort, prioritizing accuracy over scan speed. GPT-6.3 Astra is OpenAI's current flagship and supports image input and Structured Outputs. Override the model when needed (GPT-6, GPT-6.2, and GPT-6.3 Astra use high reasoning; other overrides use their model's default reasoning):

```powershell
$env:OPENAI_VISION_MODEL='gpt-6.3-astra'
```

Sheet analysis uses standard processing by default. To opt into Fast mode, set:

```powershell
$env:OPENAI_SERVICE_TIER='fast'
```

The API key must never be placed in the React client or committed to this repository. Sheet photographs are held in memory only for analysis and are not written to disk. GPT output is presented on a required verification page before registrations or new drivers are saved.

Photos retain up to 4096 pixels on their longest side. GPT-6.3 and GPT-6.2 Astra use `auto` image detail, which the Responses API documents as high-quality rendering for recent models. Older GPT-6 Astra and GPT-5.6 Sol/Terra/Luna use their documented `original` image detail to preserve small handwriting and race marks; other model overrides use `high`. Set `OPENAI_VISION_DETAIL` to a detail level supported by your model to override this. Higher image detail and reasoning effort can increase scan cost and latency. Include the printed column headers in the photo: class assignments follow those headers, including on older sheets with a different column order.

For a lower-cost model to evaluate on your sheets, try `gpt-6.1-terra`, which is designed for visual reasoning, or `gpt-6.2-sol` for a balance of capability and cost. Both support image input and Structured Outputs; compare their results on the same representative photos before choosing one for production.

Existing environment overrides take precedence over these defaults. When deploying this upgrade, update or remove any old `OPENAI_VISION_MODEL` and `OPENAI_SERVICE_TIER` settings, then restart the server. Validate accuracy on representative sheet photos before relying on the new model's results.

- [OpenAI image and vision documentation](https://developers.openai.com/api/docs/guides/images-vision)
- [GPT-6.3 Astra model](https://developers.openai.com/api/docs/models/gpt-6.3-astra)
- [GPT-6.1 Terra model](https://developers.openai.com/api/docs/models/gpt-6.1-terra)
- [GPT-6.2 Sol model](https://developers.openai.com/api/docs/models/gpt-6.2-sol)
- [Responses API image detail reference](https://developers.openai.com/api/reference/resources/responses/methods/create)
- [OpenAI Structured Outputs documentation](https://developers.openai.com/api/docs/guides/structured-outputs)
- [Create and manage an OpenAI API key](https://platform.openai.com/api-keys)

## Getting Started

1. **Install** dependencies (from workspace root):
    ```bash
    npm install
    npm install --prefix server
    npm install --prefix client
    ```
2. **Run in development**:
    ```bash
    npm run dev
    ```
3. **Open** your browser to `http://localhost:3000` to view public race lineups. Use the Admin link to sign in.
4. Print sheets from `/admin`, then choose **Scan Registration Sheet** to photograph, verify, and import racers.

## Production

1. **Build** the client:
    ```bash
    npm run build
    ```
2. **Start in production**:
    ```bash
    NODE_ENV=production npm start
    ```

In development, the React app runs on port `3000` and proxies API requests to the Express server on port `4000`. In production, Express serves the built client from `client/build`.

## SQLite data

The default database is `server/data/raceplace.sqlite`. Override its location with `SQLITE_DB_FILE`.

### Daily registration reset

Registrations automatically clear at midnight in `America/Chicago` (Central Time), including daylight saving changes. The reset runs on the server and updates connected admin screens; no browser needs to stay open. Drivers, classes, tracks, and user accounts are kept.

Old registrations also clear when the server starts after downtime and before registrations are viewed, imported, exported, or backed up. Restoring a backup keeps its driver and class data, but registrations dated before the current race day expire immediately. Export or back up registrations before midnight if you need a historical copy.

To use a different track time zone, set an IANA time zone and restart the server:

```text
REGISTRATION_TIME_ZONE=America/Chicago
```

For a brand-new database, the server automatically creates an `admin` user with the password `admin`. Change this password in User Management after the first login. You can override either initial value before the first start:

```text
INITIAL_ADMIN_USERNAME=admin
INITIAL_ADMIN_PASSWORD=replace-with-a-strong-password
```

These variables are only used when the database does not contain an administrator. Existing administrator accounts are never overwritten during startup.

On Render, mount a persistent disk and place the database on that disk, for example:

```text
SQLITE_DB_FILE=/var/data/raceplace.sqlite
```

Configure the Render web service from the repository root with:

```text
Build Command: npm run build
Start Command: npm start
```

The build script explicitly installs the client's development dependencies because Vite is required to compile the production bundle. The running server uses only its production dependencies.

## Public race lineups

The home page (`/`, also linked by `/lineups`) reads the latest event from the two Race Place LiveRC sites through `/api/race-lineups/on-road` and `/api/race-lineups/off-road`. The server reads the event and published heat sheets on each request; no LiveRC credentials or API key are required. The event name/date and retrieval time are displayed so a previous event is identifiable. Failed sheets show an error and a direct LiveRC link. The parser depends on LiveRC?s public HTML structure, so changes to that structure may require updating `server/raceLineups.js`.

Before mains are posted, the public page shows Qualifier 1 race order followed by the latest posted qualifier rankings, grouped by class with positions, names, and laps/time. Standings load on opening or refreshing the page and disappear once mains are posted.
