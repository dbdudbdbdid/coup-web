# Coup Web

`Coup Web` is a browser-based implementation of the board game Coup built with Node.js, Express, and the native `ws` WebSocket library.

## Features

- Native `ws` real-time sync, no `socket.io`
- Multi-room play with shareable room links
- Ready room, host controls, room lock, room capacity, kick player
- Challenge / pass, block / block challenge, lose influence, exchange flow
- Reconnect token support with a 45-second grace window

## Local Start

Requirements:

- Node.js 20+

Install dependencies:

```powershell
npm install
```

Start the server:

```powershell
npm start
```

Or:

```powershell
node server.js
```

After startup:

- Local: `http://localhost:3000`
- LAN: check the terminal output for the printed local network URL

## How To Test

1. Open `http://localhost:3000`
2. Enter a nickname and create a room
3. Copy the room link
4. Open the link in another browser, an incognito window, or another device
5. Both players click ready, then the host starts the game
6. During a game, refresh one client within 45 seconds to test reconnect

## Deploy To Render

This repository already includes `render.yaml`, so deployment is straightforward.

### Option A: Blueprint deploy

1. Push this project to a GitHub repository
2. Sign in to Render
3. Create a new Blueprint instance
4. Select your GitHub repository
5. Render reads `render.yaml` automatically
6. Click deploy

### Option B: Web Service deploy

If you create the service manually, use:

- Runtime: `Node`
- Build command: `npm install`
- Start command: `npm start`
- Health check path: `/healthz`
- Environment variable:
  - `HOST=0.0.0.0`

## Important Render Notes

- Free Web Services spin down after 15 minutes of no inbound traffic
- Spin-up can take about a minute on the next visit
- Free services do not keep local filesystem changes
- This game currently stores all room state in server memory, so run a single instance only

## Project Files

- `server.js`: Express + `ws` game server and room state machine
- `public/index.html`: main UI
- `public/game.js`: client interaction logic
- `public/style.css`: UI styles
- `render.yaml`: Render deployment config
