# generate-studio
#### Simple self-hosted AI video generation and recast studio
---
Use Node.js 24.15+ (24.x) or 26.14+ (26.x) and a funded Higgsfield API account. [Get an API key](https://open.higgsfield.ai/api-keys)

Add your API credential to `.env` in the repo root.

```dotenv
HF_KEY=your-api-key-id:your-api-key-secret
```

From the repo root, run these commands.

```sh
npm ci
npm run build
npm start
```

Open [Generate Studio](http://127.0.0.1:3000).
---

![Generate Studio showing a synthetic recast demo with source and result previews](docs/screenshot.png)
