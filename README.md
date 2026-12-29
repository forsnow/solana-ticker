# solana-ticker — Live Market Pulse

Minimalist, real-time cryptocurrency price monitor for **BTC**, **ETH**, and **SOL**, deployed at `https://solana.cloud.run`.

## Features

- **Real-time tick stream**: Sub-second price updates via Server-Sent Events (`/api/stream`) backed by Coinbase Exchange WebSocket with automatic Kraken REST failover.
- **24h interactive sparklines**: 15-minute 24h price trajectories with crosshair scrubbing, 24h range indicator, high/low/volume telemetry.
- **USD / CNY live toggle**: Instant currency conversion (`U` hotkey) with live exchange rates.
- **Zero external dependencies**: Pure Node.js 22 HTTP server + vanilla HTML, CSS, and ES modules.

## Run Locally

```bash
npm start
# Open http://localhost:8080
```
