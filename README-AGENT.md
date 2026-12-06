# Generate Studio

Generate Studio is a local browser app for recasting footage with Higgsfield or HotAPI, editing video with Runway, and generating or editing images with Black Forest Labs.

## Setup

Use Node.js 24 LTS (24.15 or newer in the 24.x line) or Node.js 26 LTS (26.14 or newer in the 26.x line) with npm. The app uses the SQLite module bundled with Node. Use a current browser with H.264 playback support.

1. Run npm ci in the project directory.
2. Create an API credential in the [Higgsfield console](https://open.higgsfield.ai/api-keys). Create a local .env file with HF_KEY set to the complete copied credential. Omit the Authorization header's Key prefix from the value. You can also set HF_KEY in the server process environment. The app starts with history available when a key is missing.
   - Optional, for MiniMax H3 Recast: create a key on the API keys page of the [HotAPI dashboard](https://hotapi.ai/) and set HOTAPI_API_KEY to the whole `hk_live_…` value. HotAPI is prepaid with no automatic top-up: USDT from $10 with no fee, or card from $20 with a 5% fee. Either key alone is enough; models from a provider without a key are shown disabled.
3. Set STUDIO_PASSWORD in .env. The studio refuses to start without it. Run npm run build followed by npm start. Open the local studio and choose Content, Images, Recast, Video Edit, Downloader, or Trim. [Local studio](http://127.0.0.1:4300/)
4. For development, run npm run dev and open [the Vite workspace](http://127.0.0.1:5173). Vite proxies the API to a dev server on 127.0.0.1:4301, which keeps its own jobs, uploads and sign-in salt in `data-dev/` and ignores `PUBLIC_ORIGIN`. Dev can run while the production service is up without touching its data.

Enter credentials in the local environment. Keep .env, other secret files, and the data directory out of Git. The browser receives only a flag indicating whether a credential is configured.

## Studio password

Every page, file, and API route requires the studio password, including requests from this machine. Set `STUDIO_PASSWORD` in `.env` to at least 12 characters, preferably a passphrase of several random words. The value is used exactly as written. The server prints a setup message and exits if the password is missing or too short.

- Sign in once per browser. The browser stores an HttpOnly session cookie and renews it each time you open a page. It stays signed in until you clear its browser data, or after about 400 days without a visit.
- To sign out every browser, change `STUDIO_PASSWORD` and restart the server. Deleting the `data` directory also signs out every browser.
- After 10 incorrect passwords within 15 minutes, sign-in is locked until the window clears. Restarting the server also clears the lock.
- Sessions are signed with a key derived from the password and a random salt in `data/auth-salt`. Keep that file with the rest of `data` when backing up.
- In development, Vite serves pages without a sign-in. The API still requires one. Use the Sign in page on the Vite URL to get a session.

## Remote access

The server only listens on 127.0.0.1:4300. To reach it from elsewhere, forward a public HTTPS hostname to `http://127.0.0.1:4300` with a tunnel such as Cloudflare Tunnel. Then set `PUBLIC_ORIGIN` in `.env` to that address and restart. Keep the address in `.env` so it stays out of Git.

```dotenv
PUBLIC_ORIGIN=https://studio.example.com
```

- Without `PUBLIC_ORIGIN`, the studio rejects every request addressed to another hostname with "Open the studio using its local address."
- The value must be an `https://` address with no path, and it cannot be a local address. The server prints a setup message and exits if it is invalid.
- The studio password applies to the public address too. Session cookies issued through it are marked Secure, so browsers only send them over HTTPS.
- Recast and Video Edit upload files in 8 MiB chunks, so no request comes near the 100 MB request body cap of Cloudflare's Free plan. Images sends its references, at most 30 MiB, in one request. Results and downloads are responses, which the cap does not affect.

## Run as a service

On a machine that keeps the studio running, install it as a user systemd service. The service runs `src/server/main.ts` from this directory on 127.0.0.1:4300 with `.env` and `data/`, starts at boot, and restarts after a crash.

1. Run `npm run service:install` once. It writes `~/.config/systemd/user/generate-studio.service` with this directory and the current Node.js path, then enables the service. Run it again after moving the project or changing the Node.js install.
2. Run `npm run deploy` after each change. It stops at the first failure and leaves the running service untouched. The steps:
   1. `npm ci`
   2. `npm run typecheck`
   3. `npm test`
   4. `npm run build`
   5. `npm run test:browser`
   6. Restart the service.
   7. Wait up to 30 seconds for the sign-in page to answer. If it does not, deploy prints the last 40 log lines and exits with an error.

- Deploy restarts the service even while jobs are running. Restart when nothing is in progress.
- Follow the log with `journalctl --user -u generate-studio -f`. Stop or start the service with `systemctl --user stop generate-studio` and `systemctl --user start generate-studio`.
- Restart the service after editing `.env`.
- User services only start at boot without a login when lingering is on. Check with `loginctl show-user "$USER" -p Linger`, and enable it with `sudo loginctl enable-linger "$USER"`.
- Stop the service before running `npm start` by hand, since both use port 4300.

## Recast a video

1. Choose a model. **Genjutsu Light** accepts 4–15 second clips and keeps the source audio. **Genjutsu** costs about twice as much or more, accepts 4–30 second clips, and needs at least 409,600 pixels per frame, such as 480×854 or 640×640. **Seedance 2.5** (ByteDance's video edit model, through Higgsfield) accepts 4–30 second clips at 24 FPS or more and at least 407,696 pixels per frame, needs a prompt, and refuses media with real human faces. **MiniMax H3 Recast** (through HotAPI) replaces one to three people in a 5–16 second clip of up to 25 MB, keeps the background, cuts and the source's own audio, and has no documented block on real faces; HotAPI's terms require the depicted person's permission. The model cards are grouped by provider. The browser remembers the last model you used.
2. Choose a prepared H.264 MP4 with AAC audio or no audio, at most 100 MiB, within the model's length and frame-rate limits (16+ FPS for the Genjutsu models, 24+ for Seedance). Clips over the limit are refused rather than sent for the provider to cut, so shorten them in **Trim** first. For MiniMax H3 Recast the clip must also be at most 25 MB; export at a lower bitrate if a short clip is still too large.
3. Add one to eight JPEG, PNG, or WebP reference images at up to 10 MiB each (one to three for MiniMax H3 Recast, one per person to replace). References are attached to a single run.
4. Edit the prompt to identify what should change, or leave it blank for the Genjutsu models. Seedance needs one, such as "Replace the person in the video with the character in image 1." Choose 480p, 720p, or 1080p.
   - With Seedance, also choose the audio: **Keep source audio** (the default; the studio puts the source's audio track back on the result with ffmpeg, so ffmpeg must be on the PATH), **Generate new audio** (Seedance makes its own), or **Silent**.
   - With MiniMax H3 Recast, choose a mode instead of a resolution. **Normal** ($0.02/s, 832×480) replaces the face and upper body and keeps the source's lower-body outfit shape. **Planner** ($0.10/s, 1280×736) replaces the whole body, outfit and shoes. The prompt is optional with one image. With two or three, it is required and must name each image in order as `<Character1>`, `<Character2>`, `<Character3>`, for example "Replace <Character1> with the person in image 1 and <Character2> with the person in image 2."
   - Seedance's **Draft preview** runs at 480p first. When the draft is ready, its details offer **Finalize at 1080p**, which starts a new paid job from the draft's inputs and settings without uploading again. Higgsfield keeps drafts for seven days, so finalize within that time. The draft shows **View final** once finalized, and the final shows **View draft**.
5. Review the approximate cost and select Generate video. This sends the source and references to the model's provider and can spend your API balance. HotAPI's upload links expire after 24 hours.
6. Preview the saved output or use Download. Pick an older run from Job history to see its source, references, prompt, and result.

The studio displays the source and result at their measured display ratios. It uploads the source unchanged and saves the provider's output bytes unchanged, including the audio returned by Higgsfield. The estimate uses the source length rounded up to a whole second and the public per-second rates at 480p, 720p, and 1080p: Genjutsu Light $0.0739, $0.1471, and $0.2936; Genjutsu $0.1540, $0.3446, and $0.8346; Seedance 2.5 $0.1387, $0.3264, and $0.7858. A draft costs the 480p rate and finalizing it costs the 1080p rate again. Check the Higgsfield console for the actual charge. MiniMax H3 Recast bills max(5, rounded-up seconds) at its mode's rate, so a clip under five seconds costs as much as five; HotAPI reports the exact charge at submission, which the job details show as Charged, and refunds failed tasks. Genjutsu Light's page says it keeps the source audio; Genjutsu's page doesn't say. Jobs created before the model choice existed are Genjutsu Light jobs. Seedance's 1080p output may be HEVC, which some browsers can't play; the details then suggest Download and a player such as VLC or QuickTime. ByteDance also sells Seedance directly through BytePlus ModelArk, but that service isn't offered in the US, so the studio uses Higgsfield's copy with the same `HF_KEY`. [Genjutsu Light rates](https://open.higgsfield.ai/models/higgsfield/genjutsu-light/object-swap/v1.0/playground), [Genjutsu rates](https://open.higgsfield.ai/models/higgsfield/genjutsu/object-swap/v1.0/playground), [Seedance 2.5 rates](https://open.higgsfield.ai/models/bytedance/seedance-2.5/video-edit/playground)

## Edit a video with Aleph 2.0

1. Create a key and add credits in your Runway Dev project. Set `RUNWAYML_API_SECRET` in the local `.env` and restart the server. [Runway Dev setup](https://docs.dev.runwayml.com/guides/setup/)
2. Open **Video Edit** and upload an H.264 MP4 with AAC audio or no audio. Use a 2–30 second clip at up to 30 FPS and 200 MB. You can also download a finished Recast and upload its MP4 here.
3. Describe what to change and what to keep. Optionally add up to five JPEG, PNG, or WebP edited stills, each from 512 bytes to 10 MiB. Match the source framing and enter the time of each still or select **Use playhead**.
4. Review the estimate and select **Run edit**. Video Edit uses Runway Dev credits at $0.28 per second with a $0.56 minimum for MP4. Preview the result alongside the source and use **Download** to save a copy. [Runway pricing](https://dev.runway.com/pricing)

Video Edit media is stored under `data/video-edit-jobs`, with history in `data/studio.sqlite`. **Resume** checks the saved Runway task or retries saving its result. If you see **Submission unconfirmed**, check the Runway Dev project before starting a new paid edit. [Runway output handling](https://docs.dev.runwayml.com/assets/outputs/)

## FLUX.3 Image

Create an API key and add credits in the Black Forest Labs dashboard. Set `BFL_API_KEY` to the copied key in your local `.env` and restart the server. Open **Images**, enter a prompt, and optionally attach up to ten JPEG, PNG, or WebP photos. Each photo must be at least 256 pixels on each side and at most 16 MP. The studio accepts up to 10 MiB per file and 30 MiB combined. [BFL dashboard](https://dashboard.bfl.ai) · [FLUX.3 Image API reference](https://docs.bfl.ai/api-reference/utility/generate-an-image-with-flux-3)

Each **Generate image** click submits one request to BFL using your API balance. Image history and results are kept in `data/studio.sqlite` and `data/image-jobs`. **Resume** checks a known request again. If you see **Submission unconfirmed**, check your BFL project before generating again.

## Download a video

Open **Downloader**, paste a video link, and select **Save video**. The server runs [yt-dlp](https://github.com/yt-dlp/yt-dlp) in the background and saves the result as an MP4 in the job and in Content › Downloads.

1. Run `npm run yt-dlp:install` once, then restart the studio. It downloads the latest official `yt-dlp_linux` release, checks it against the release's SHA-256 checksums, and installs it as `~/.local/bin/yt-dlp`. The studio uses `YT_DLP_PATH` if set, then that file, then `yt-dlp` on the PATH. The systemd service's PATH does not include `~/.local/bin`, so the studio looks there itself.
2. `npm run deploy` runs `yt-dlp -U` first, because sites change often and an old yt-dlp stops working. A failed update only prints a warning.

- Any `http` or `https` link is accepted, for any site yt-dlp supports. yt-dlp's generic extractor will fetch whatever address is entered, including addresses on the local network. Only signed-in users can submit links.
- Downloads use `-t mp4`, which prefers H.264 video and AAC audio, merged by ffmpeg (required) into an MP4. YouTube usually offers H.264 up to 1080p. The Node.js that runs the studio is passed as yt-dlp's JavaScript runtime with `--js-runtimes node:<path>`, so Deno is not needed.
- `--ignore-config` keeps local yt-dlp config files out of the studio's downloads. `--no-playlist -I 1` saves one video, even for a playlist link. `--match-filters !is_live` skips live streams. `--max-filesize 2000000000` and a check of the finished file cap downloads at 2 GB. The link is always the last argument, after `--`, and no shell is involved.
- yt-dlp runs in its own process group. Deleting a running download stops it and the ffmpeg processes it started, and removes its partial files. Restarting the studio stops a download and resumes it on the next start.
- A failed download shows the last `ERROR:` line from yt-dlp and removes its partial files.

## Trim a video

Open **Trim**, then either select **Upload video** (MP4, MOV, or WebM, up to 2 GB) or **Choose from Content** to use any video in Artifacts, Uploads, or Downloads. Drag the yellow handles, or type Start and End in seconds, and select **Play selection** to loop the range. Badges show whether the length fits Recast with Genjutsu Light (4–15 s), Genjutsu (4–30 s) or MiniMax H3 Recast (5–16 s), and Video Edit (2–30 s). **Save trim** cuts the clip on the server and saves it in the job and in Content › Artifacts as `<source name> (<start>s–<end>s).mp4`.

- ffmpeg must be on the PATH when the studio starts. Without it, Trim says to install ffmpeg and restart.
- Every trim is re-encoded: `-ss` before `-i` for a fast, frame-accurate start, then H.264 (`libx264 -preset fast -crf 18`, yuv420p, even width and height) with AAC 192 kb/s audio and `+faststart`. The result always meets Recast's and Video Edit's codec requirements. Phone rotation is applied.
- HDR sources (HLG, as iPhones record, or PQ), detected by Mediabunny, are tone-mapped to standard range with `zscale` and `tonemap=hable`, so they don't look washed out.
- Uploaded sources are also saved to Content › Uploads. Sources chosen from Content are hard-linked into the job folder (copied if a link isn't possible), so they use no extra space and are unaffected if the Content item is deleted later.
- The selection must be at least half a second. The server checks the range against the duration it measures itself. An end up to a quarter-second past that duration is treated as the end of the video, because browsers can measure slightly longer.
- The browser has to play the source to show the trimmer. Desktop Chrome may not play HEVC MOV files from an iPhone; Safari and phones do.
- One trim runs at a time. A running trim can't be deleted. Restarting the studio stops ffmpeg, and the trim runs again from the start on the next start.

## Recovery and storage

The server listens on loopback. Back up the entire `data` directory with the server stopped to retain job history, job media, and the Content library together.

Content stores separate copies of accepted uploads, saved AI outputs, and downloaded videos under `data/content/uploads`, `data/content/artifacts`, and `data/content/downloads`. Downloader jobs keep their MP4 in `data/download-jobs`, and Trim jobs keep their source and result in `data/trim-jobs`. On upgrade, the studio imports surviving job media once. Use Content to preview, download, or delete library copies. Use job history to delete a job and its copies. To remove the media from both places, delete it in Content and delete the job.

- Closing the browser leaves the worker running. Restarting the server restores pending work and uses saved Higgsfield request IDs and HotAPI task IDs to check accepted jobs.
- If polling or saving pauses, check the displayed issue and select Resume. Resume checks the existing request. Higgsfield may expire unsaved output URLs, so keep the server running until the download has been saved. [Higgsfield retention](https://docs.higgsfield.ai/docs/concepts/billing-and-retention.md)
- If the studio shows Submission unconfirmed, check the Higgsfield Requests page or the HotAPI dashboard's task list before starting another paid run.
- If the server reports a credential error, confirm that the key belongs to the account with model access and API balance, then restart the server. If port 4300 is in use, stop the other process occupying it.

## Maintainer notes

The React and Vite client uses the local Fastify API. Images streams multipart media to a staging directory. Recast and Video Edit upload each file first, then submit a JSON job that names the uploads. The server validates media with Mediabunny and image-size. SQLite holds jobs and their recovery state. The background worker submits one job at a time and atomically places verified downloads into that job's directory.

The server uses Higgsfield's shared REST authentication scheme, Authorization: Key, because the platform quickstart and shared auth docs agree. The Object Swap model page also gives a conflicting Bearer example. Obtain signed media upload URLs with POST /files/generate-upload-url, send each file with PUT and the returned headers, then POST video_url, image_urls, prompt, and resolution to the job's model endpoint, /higgsfield/genjutsu-light/object-swap/v1.0 or /higgsfield/genjutsu/object-swap/v1.0. Both take the same body; Genjutsu rejects extra fields. Seedance 2.5 posts to /bytedance/seedance-2.5/video-edit with the same fields plus generate_audio (true only for Generate new audio) and draft: true for drafts; it also rejects extra fields. Finalizing posts { draft_id, resolution: "1080p" } to /bytedance/seedance-2.5/finalize-draft, where draft_id is the draft's request_id, and returns a new request_id; the finalize job saves that body and skips the uploads. Keep source audio remuxes after download with `-map 0:v:0 -map 1:a:0? -c copy -shortest`. Model settings live in `recastModels` in `src/shared/recast.ts`. The local job UUID doubles as the Idempotency-Key. Retry an ambiguous submission with the saved body and key for up to 15 minutes. After receiving request_id, use the status endpoint until a terminal response and download video.url on success. Keep all authenticated calls server-side. Each provider implements `RecastProvider` (`src/server/provider.ts`), and the worker picks one from the model's `provider`. [REST quickstart](https://open.higgsfield.ai/quick-start), [Authentication](https://docs.higgsfield.ai/docs/authentication.md), [Genjutsu Light reference](https://open.higgsfield.ai/models/higgsfield/genjutsu-light/object-swap/v1.0/api-reference), [Genjutsu reference](https://open.higgsfield.ai/models/higgsfield/genjutsu/object-swap/v1.0/api-reference), [Seedance 2.5 reference](https://open.higgsfield.ai/models/bytedance/seedance-2.5/video-edit/api-reference), [Idempotent requests](https://docs.higgsfield.ai/docs/concepts/idempotency.md)

HotAPI (`src/server/hotapi.ts`) uses `Authorization: Bearer` at https://api.hotapi.ai. Its requests go over HTTP/1.1 (`src/server/http1-fetch.ts`), not Node's fetch: Node's fetch negotiates HTTP/2 with HotAPI's Cloudflare front, a large upload can end in a TLS bad-record-MAC alert, and Node then keeps reusing the dead session (ERR_HTTP2_INVALID_SESSION) until the process restarts. Each file goes to POST /v1/uploads as multipart field `file` and returns a public `url` that expires in 24 hours. MiniMax H3 Recast posts `{ video_url, reference_image_urls, mode, prompt? }` to /v1/minimax-h3-recast-spicy, with the job UUID as Idempotency-Key; the schema rejects other fields, and the prompt is left out when empty. The 202 reply carries a task `id` and `estimated_credits_cost` (1000 credits are $1), saved as `charged`. The same key and body return the original task; a different body gets 409, so retries replay the saved body exactly and never re-upload. Poll GET /v1/tasks/{id}, starting at 5 s: pending and queued map to queued, processing to in progress, succeeded to completed with `output.assets[0].url` (downloaded without the key), cancelled to canceled, expired to failed, and failed to failed or, when `error.code` names content policy or moderation, to moderated, with `error.message` shown. Errors use `{ error: { type, code, message, request_id } }`; `request_id` becomes the support ID. 401 is a bad key, 402 an empty balance, 400 `content_policy_violation` a free refusal, and 408, 429 and 5xx are retried with `Retry-After`. Two doc conflicts are open until a live run settles them: the changelog calls the field `enhance_mode` while the spec says `mode` (the studio sends `mode`), and the uploads guide says images only while the spec accepts MP4, MOV and WebM up to 25 MB. [HotAPI OpenAPI spec](https://api.hotapi.ai/docs/json), [HotAPI docs](https://hotapi.ai/)

Run npm run typecheck, npm test, npm run build, and npm run test:browser. The browser test uses installed Google Chrome and the built site. Tests use generated geometric fixture media and fake Higgsfield and HotAPI upstreams. Real account access, billing, and recast quality require a separately approved live check.

### Uploads

Recast, Video Edit, and Trim files go through a chunked, resumable upload API before the job is submitted:

- `POST /api/uploads` with `{ size }` creates an upload of up to 2 GB and returns its `id`. Each workspace applies its own lower limit when a job claims the upload, such as 200 MB for Video Edit.
- `PUT /api/uploads/:id?offset=N` with an `application/octet-stream` body writes at most 8 MiB at the current received count. A different offset gets 409 with `received`.
- `GET /api/uploads/:id` returns `{ size, received }`.
- The job `PUT` refers to finished uploads as `{ upload, name }`. Submitting moves each file into the job's staging directory, so an upload can be claimed once, and then runs the usual per-file checks and limits.

The browser retries a failed chunk up to five times with backoff, resuming from the received count. It remembers each file's upload, so selecting Generate, Run edit, or Save trim again after a failure resumes rather than restarting. Uploads live in `data/uploads/`. Ones left unclaimed for 24 hours are removed at startup and whenever a new upload starts.
