# generate-studio
#### Simple self-hosted AI video generation and recast studio
---
Use Node.js 24.15+ (24.x) or 26.14+ (26.x).

Add the API key for each workspace you want to use to `.env` in the repo root. Fund the corresponding provider account. [Higgsfield API keys for Recast](https://open.higgsfield.ai/api-keys) · [HotAPI dashboard for MiniMax H3 Recast](https://hotapi.ai/) · [Runway Dev setup for Video Edit](https://docs.dev.runwayml.com/guides/setup/) · [Black Forest Labs dashboard for Images](https://dashboard.bfl.ai)

```dotenv
STUDIO_PASSWORD=choose-a-long-passphrase
HF_KEY=your-api-key-id:your-api-key-secret
HOTAPI_API_KEY=hk_live_your-hotapi-key
RUNWAYML_API_SECRET=your-runway-api-key
BFL_API_KEY=your-bfl-api-key
```

From the repo root, run these commands.

```sh
npm ci
npm run build
npm start
```

To run the studio as a background service instead, run `npm run service:install` once. After each change, run `npm run deploy` to test, build and restart it.

Restart the server after changing `.env`. [Recast](http://127.0.0.1:4300/recast) · [Video Edit](http://127.0.0.1:4300/video-edit) · [Images](http://127.0.0.1:4300/images)
---

## Screenshots

The screenshots use synthetic demo media.

### Images

![Images workspace with a generated poster, reference, prompt, and job history](docs/images.png)

### Recast

![Recast workspace with side-by-side source and recast videos](docs/recast.png)

### Video Edit

![Video Edit workspace with an Aleph 2.0 edit and its source video](docs/video-edit.png)

### Content

![Content library showing Artifacts and Uploads with per-item download buttons](docs/content.png)
