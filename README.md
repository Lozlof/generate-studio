# generate-studio
#### Simple self-hosted AI video generation and recast studio
---
Use Node.js 24.15+ (24.x) or 26.14+ (26.x).

Add the API key for each workspace you want to use to `.env` in the repo root. Fund the corresponding provider account. [Higgsfield API keys for Recast](https://open.higgsfield.ai/api-keys) · [Runway Dev setup for Video Edit](https://docs.dev.runwayml.com/guides/setup/) · [Black Forest Labs dashboard for Images](https://dashboard.bfl.ai)

```dotenv
HF_KEY=your-api-key-id:your-api-key-secret
RUNWAYML_API_SECRET=your-runway-api-key
BFL_API_KEY=your-bfl-api-key
```

From the repo root, run these commands.

```sh
npm ci
npm run build
npm start
```

Restart the server after changing `.env`. [Recast](http://127.0.0.1:3000/recast) · [Video Edit](http://127.0.0.1:3000/video-edit) · [Images](http://127.0.0.1:3000/images)
---

![Generate Studio showing a synthetic recast demo with source and result previews](docs/screenshot.png)
